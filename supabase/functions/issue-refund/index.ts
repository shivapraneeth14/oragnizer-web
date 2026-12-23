import { adminMfaRequiredResponse, adminMfaSatisfied } from "../_shared/admin-mfa.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { attemptRefund, refundAmountForPayment } from "../_shared/refunds.ts"
import { logError } from "../_shared/logger.ts"
import { logOrganizerActivity } from "../_shared/authz.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


// Manual single-booking refunds are platform-admin only. Community owners,
// legacy team members, and delegated access grants must not issue them.
// For a confirmed booking the ticket price is refunded and the platform fee is kept.
// Refund issuance is claim-guarded by _shared/refunds.attemptRefund so two
// concurrent requests cannot refund the same payment twice; the loser gets a
// clean 409.
Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: userError } = await supabase.auth.getUser(token)
    if (userError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "issue-refund")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { data: callerProfile, error: callerProfileErr } = await supabase
      .from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle()
    if (callerProfileErr) throw callerProfileErr
    if (callerProfile?.is_admin !== true) {
      return new Response(JSON.stringify({ error: "Only platform administrators can issue refunds." }), {
        status: 403,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }
    if (!(await adminMfaSatisfied(supabase, req))) return adminMfaRequiredResponse(req)

    const { payment_id } = await req.json()
    if (!payment_id) return new Response(JSON.stringify({ error: "Payment ID required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { data: payment, error: paymentErr } = await supabase
      .from("payments")
      .select("id, status, refund_status, razorpay_payment_id, amount, registration_id, platform_fee, organizer_share")
      .eq("id", payment_id)
      .maybeSingle()
    if (paymentErr || !payment) return new Response(JSON.stringify({ error: "Payment not found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })

    if (payment.status !== "success" || !payment.razorpay_payment_id) {
      return new Response(JSON.stringify({ error: "Payment is not refundable in its current state" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    if (payment.refund_status && !["requested", "failed"].includes(payment.refund_status)) {
      return new Response(JSON.stringify({ error: `Refund already ${payment.refund_status} for this payment` }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { data: registration } = await supabase
      .from("registrations")
      .select("id, event_id, user_id, status")
      .eq("id", payment.registration_id)
      .maybeSingle()
    if (!registration) return new Response(JSON.stringify({ error: "Registration not found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })

    if (registration.status === "attended") {
      return new Response(JSON.stringify({ error: "Cannot refund — this attendee has already attended the event." }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { data: event } = await supabase
      .from("events")
      .select("id, community_id, title")
      .eq("id", registration.event_id)
      .maybeSingle()
    if (!event) return new Response(JSON.stringify({ error: "Event not found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })

    // REF-001 & REF-002: Atomically cancel registration (releasing ticket & QR, decrementing
    // capacity exactly once) and acquire the refund claim in one database transaction.
    const { data: cancelClaimResult, error: cancelClaimErr } = await supabase.rpc(
      "cancel_registration_and_claim_refund",
      {
        p_payment_id: payment.id,
        p_caller_id: user.id,
      }
    )
    if (cancelClaimErr) {
      console.error("cancel_registration_and_claim_refund error:", cancelClaimErr)
      return new Response(JSON.stringify({ error: "Failed to cancel registration and claim refund" }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    if (cancelClaimResult?.error) {
      if (cancelClaimResult.error === "not_refundable_attended") {
        return new Response(JSON.stringify({ error: "Cannot refund — this attendee has already attended the event." }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      if (cancelClaimResult.error === "already_cancelled") {
        return new Response(JSON.stringify({ error: "Registration is already cancelled" }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      if (String(cancelClaimResult.error).startsWith("Unauthorized")) {
        return new Response(JSON.stringify({ error: "Not authorized to refund this payment" }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      return new Response(JSON.stringify({ error: cancelClaimResult.message || cancelClaimResult.error }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    let outcome
    try {
      // The RPC above already cancelled the ticket and claimed the refund in
      // one transaction. Re-claiming here would answer 'conflict' against our
      // own fresh claim and silently skip the provider refund.
      outcome = await attemptRefund(
        supabase,
        payment,
        Number(cancelClaimResult.amount ?? refundAmountForPayment(payment)),
        "organizer_issue_refund",
        { claimHeld: true, attempt: cancelClaimResult.claim_attempt }
      )
    } catch (err) {
      console.error("issue-refund error:", err)
      await supabase.from("payment_audit_log").insert({
        action: "refund_failed",
        payment_id: payment.id,
        details: {
          error: String(err),
          triggered_by: user.id,
          event_id: event.id,
          note: "Registration cancelled atomically — reconcile will retry refund",
        },
      })
      return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (outcome.status === "conflict") {
      return new Response(JSON.stringify({ error: "Refund is already being processed for this payment." }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    if (outcome.status === "already_refunded") {
      return new Response(JSON.stringify({ error: `Refund already ${outcome.refund_status || "issued"} for this payment` }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const refundedAmount = Math.max(Number(cancelClaimResult.amount ?? refundAmountForPayment(payment)), 0)
    const platformFee = Math.max(Number(payment.platform_fee ?? 0), 0)
    if (platformFee > 0) {
      await supabase.from("payment_audit_log").insert({
        action: "platform_fee_kept",
        payment_id: payment.id,
        details: {
          fee_amount: platformFee,
          reason: "organizer_issue_refund",
          note: `Platform fee kept — ₹${(refundedAmount / 100).toFixed(2)} is refunded to the customer and the ₹${(platformFee / 100).toFixed(2)} platform fee is retained.`,
        },
      })
    }

    await logOrganizerActivity(supabase, {
      communityId: event.community_id,
      actorId: user.id,
      action: "refund.issued",
      targetType: "registration",
      targetId: registration.id,
      summary: `Issued refund for "${event.title}"`,
      details: { payment_id: payment.id, refund_amount: refundedAmount, payment_amount: payment.amount, fee_kept: platformFee },
    })

    await supabase.from("audit_log").insert({
      actor_id: user.id,
      action: "registration_cancelled",
      target_type: "registration",
      target_id: registration.id,
      details: {
        reason: "organizer_issue_refund",
        payment_id: payment.id,
        decremented_capacity: cancelClaimResult.decremented_capacity,
      },
    })

    if (registration.user_id) {
      await supabase.from("notifications").insert({
        user_id: registration.user_id,
        type: "refund_initiated",
        title: "Refund Initiated",
        body: `Refund of ₹${(refundedAmount / 100).toFixed(2)} for "${event.title}" has been initiated by the organizer.`,
        payload: { event_id: event.id, payment_id: payment.id, registration_id: registration.id, amount: refundedAmount },
      })
    }

    return new Response(JSON.stringify({ success: true, refund_id: outcome.refund_id, amount: refundedAmount, fee_kept: platformFee, status: outcome.refund_status }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    logError("issue-refund", err)
    return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})
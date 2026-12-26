import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { attemptRefund } from "../_shared/refunds.ts"
import { checkPolicyAcknowledgement, TRANSACTION_POLICY_VERSION } from "../_shared/consent.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


// Claw back the organizer's share from the community wallet. POLICY: on a
// customer self-cancellation the platform fee is NEVER refunded — only the
// organizer's share goes back to the customer. The unified refund policy also
// keeps the platform fee for confirmed bookings on organizer cancellation.
// `refundAmount` IS the organizer share (amount − persisted platform fee).
// The clawback itself runs inside the refund-claim RPC (exactly once).

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: userError } = await supabase.auth.getUser(token)
    if (authUnavailable(userError)) return new Response(JSON.stringify({ error: AUTH_UNAVAILABLE_MESSAGE }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (userError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "cancel-registration")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json()
    const ack = checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)
    if (!ack.ok) return new Response(JSON.stringify({ error: ack.error }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    const { event_id } = body
    const ackSource = ack.source
    if (!event_id) return new Response(JSON.stringify({ error: "Event ID required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    // Include cancelled rows so a retry after a failed refund can recover the
    // existing debt instead of returning a misleading 404.
    const { data: registration, error: findError } = await supabase
      .from("registrations")
      .select("id, event_id, status")
      .eq("event_id", event_id)
      .eq("user_id", user.id)
      .order("registered_at", { ascending: false })
      .limit(1)
      .maybeSingle()

    if (findError) {
      console.error("cancel-registration lookup failed:", findError)
      return new Response(JSON.stringify({ error: "We could not load your booking. Please try again." }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    if (!registration) return new Response(JSON.stringify({ error: "No active registration found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { data: eventInfo, error: eventError } = await supabase
      .from("events")
      .select("id, community_id, status, title, start_date, end_date")
      .eq("id", event_id)
      .single()

    if (eventError || !eventInfo) return new Response(JSON.stringify({ error: "Event not found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const isAlreadyCancelled = registration.status === "cancelled"

    // Event cancellation / the 24h cutoff only gate a NEW cancellation. A
    // retry of an already-cancelled registration must still be allowed so the
    // customer's outstanding refund can be recovered.
    if (!isAlreadyCancelled) {
      if (["cancelled", "cancelling"].includes(eventInfo.status)) return new Response(JSON.stringify({ error: "Event has been cancelled" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })

      // More than 24 hours before the start; until the start when the event was
      // rescheduled after this booking (TIX-7). The database decides.
      const { data: terms, error: termsError } = await supabase.rpc("cancellation_terms", { p_registration_id: registration.id })
      if (termsError || !terms) {
        console.error("cancellation_terms failed:", termsError)
        return new Response(JSON.stringify({ error: "We could not check your booking. Your ticket is unchanged. Please try again." }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      if (terms.in_time !== true) {
        const ended = new Date(eventInfo.end_date ?? eventInfo.start_date).getTime() <= Date.now()
        return new Response(JSON.stringify({
          error: ended ? "This event has ended, so the booking can no longer be cancelled." : terms.closed_message,
          code: "cancellation_closed",
        }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
    }

    // The split (fee vs ticket) was persisted when the order was created —
    // read it; never re-derive money from commission_percent.
    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .select("id, status, razorpay_payment_id, amount, platform_fee, organizer_share, refund_status, refund_claim_state, refund_amount_due, refund_attempt_count")
      .eq("registration_id", registration.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle()
    // Without this a failed lookup would look like a free ticket and cancel a
    // paid booking with no refund.
    if (paymentError) {
      console.error("cancel-registration payment lookup failed:", paymentError)
      return new Response(JSON.stringify({ error: "We could not check your payment. Your ticket is unchanged. Please try again." }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (!isAlreadyCancelled && registration.status === "pending") {
      // A pending booking is only cancellable when the money was actually
      // captured (webhook lost / confirm never ran) — otherwise the user is
      // mid-checkout and the cancel is meaningless.
      const canCancelPending = payment?.status === "success" && !!payment.razorpay_payment_id
      if (!canCancelPending) {
        return new Response(JSON.stringify({ error: "No active registration found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
    }

    let refund: Record<string, unknown> = {
      initiated: false,
      reason: "no_payment",
      decremented_capacity: false,
    }

    // One durable acknowledgement per cancellation. Retries of an already
    // cancelled registration reuse the row instead of writing duplicates.
    if (payment) {
      const { data: priorAck, error: priorAckError } = await supabase
        .from("payment_audit_log")
        .select("id")
        .eq("action", "cancellation_policy_ack")
        .eq("payment_id", payment.id)
        .limit(1)
        .maybeSingle()
      if (priorAckError) {
        console.error("cancellation acknowledgement lookup failed:", priorAckError)
        return new Response(JSON.stringify({ error: "Could not record your acknowledgement. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      if (!priorAck) {
        const { error: ackErr } = await supabase.from("payment_audit_log").insert({
          action: "cancellation_policy_ack",
          payment_id: payment.id,
          details: {
            acknowledged: true,
            policy_version: TRANSACTION_POLICY_VERSION,
            source: ackSource,
            registration_id: registration.id,
          },
        })
        if (ackErr) {
          console.error("cancellation acknowledgement audit failed:", ackErr)
          return new Response(JSON.stringify({ error: "Could not record your acknowledgement. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
      }
    } else {
      const { data: priorAck, error: priorAckError } = await supabase
        .from("audit_log")
        .select("id")
        .eq("action", "cancellation_policy_ack")
        .eq("target_type", "registration")
        .eq("target_id", registration.id)
        .limit(1)
        .maybeSingle()
      if (priorAckError) {
        console.error("cancellation acknowledgement lookup failed:", priorAckError)
        return new Response(JSON.stringify({ error: "Could not record your acknowledgement. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
      if (!priorAck) {
        const { error: ackErr } = await supabase.from("audit_log").insert({
          actor_id: user.id,
          action: "cancellation_policy_ack",
          target_type: "registration",
          target_id: registration.id,
          details: {
            acknowledged: true,
            policy_version: TRANSACTION_POLICY_VERSION,
            source: ackSource,
          },
        })
        if (ackErr) {
          console.error("cancellation acknowledgement audit failed:", ackErr)
          return new Response(JSON.stringify({ error: "Could not record your acknowledgement. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
      }
    }

    // No captured payment (free / unpaid): just release the ticket.
    if (!payment || !payment.razorpay_payment_id || !["success", "refunded"].includes(payment.status ?? "")) {
      if (!isAlreadyCancelled) {
        const { data: decremented, error: cancelErr } = await supabase.rpc("cancel_registration_and_decrement", {
          p_registration_id: registration.id,
          p_deleted_at: new Date().toISOString(),
        })
        if (cancelErr) {
          // Never report success for a cancel that did not run.
          console.error("cancel_registration_and_decrement error:", cancelErr)
          return new Response(JSON.stringify({ error: "Cancellation failed — your ticket is unchanged. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
        if (decremented !== true) {
          // `false` means the row was already cancelled, attended, or changed
          // under us — none of which may be reported as a cancellation.
          return new Response(JSON.stringify({ error: "This ticket could not be cancelled. Refresh and try again, or contact the organizer." }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
        refund.decremented_capacity = registration.status === "confirmed"
      }
      return new Response(JSON.stringify({ success: true, refund }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // ONE transaction: cancel the ticket, release capacity exactly once, and
    // persist the refund debt (never a cancelled ticket without a debt).
    const { data: cancelClaim, error: cancelClaimErr } = await supabase.rpc(
      "customer_cancel_registration_and_claim_refund",
      { p_payment_id: payment.id, p_user_id: user.id },
    )

    if (cancelClaimErr) {
      console.error("customer_cancel_registration_and_claim_refund error:", cancelClaimErr)
      return new Response(JSON.stringify({ error: "Failed to cancel registration" }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (cancelClaim?.error) {
      const status = cancelClaim.error === "not_refundable_attended" ? 409
        : cancelClaim.error === "event_cancelled" ? 410
        : cancelClaim.error === "unauthorized" ? 403
        : 400
      return new Response(JSON.stringify({
        error: cancelClaim.message || cancelClaim.error,
        code: cancelClaim.error,
      }), { status, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // POLICY: customer self-cancellation refunds the ticket only — the
    // platform fee (flat fee + GST, persisted at order creation) is NOT
    // refundable on a self-cancel; it stays with the platform.
    const fee = Math.max(Number(payment.platform_fee ?? 0), 0)
    // Always use the debt persisted by the RPC, never re-derive after a retry.
    const refundAmount = Math.max(
      Number(cancelClaim?.amount ?? (Number(payment.amount) - fee)),
      0,
    )

    if (cancelClaim?.settled_zero === true) {
      return new Response(JSON.stringify({
        success: true,
        refund: { initiated: false, reason: "nothing_to_refund", amount: 0, fee_kept: fee, status: "processed", decremented_capacity: cancelClaim.decremented_capacity === true },
      }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const failedAttempt = payment.refund_status === "failed" || payment.refund_claim_state === "failed"

    // Already settled or already in flight at the provider: report the state.
    if (cancelClaim?.already_refunded && !failedAttempt) {
      return new Response(JSON.stringify({
        success: true,
        refund: {
          initiated: true,
          amount: refundAmount,
          fee_kept: fee,
          refund_id: cancelClaim.razorpay_refund_id ?? payment.razorpay_payment_id,
          status: cancelClaim.refund_status,
          decremented_capacity: cancelClaim.decremented_capacity === true,
        },
      }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // Already cancelled with no live refund: retry the persisted debt. The
    // RPC did not claim in this branch, so attemptRefund claims it safely.
    const claimHeld = cancelClaim?.already_cancelled !== true && cancelClaim?.ok === true
    const claimAttempt = Number(cancelClaim?.claim_attempt ?? 1)

    try {
      const outcome = await attemptRefund(
        supabase,
        payment,
        refundAmount,
        "registration_cancellation",
        { claimHeld, attempt: claimAttempt },
      )

      if (outcome.status === "conflict") {
        await supabase.from("payment_audit_log").insert({
          action: "refund_conflict",
          payment_id: payment.id,
          details: { note: "Refund skipped — another flow already holds the claim on this payment" },
        })
        refund = {
          initiated: false,
          reason: "in_flight",
          amount: refundAmount,
          status: "pending",
          decremented_capacity: cancelClaim?.decremented_capacity === true,
        }
      } else if (outcome.status === "already_refunded") {
        refund = {
          initiated: true,
          amount: refundAmount,
          fee_kept: fee,
          refund_id: outcome.refund_id,
          status: outcome.refund_status,
          decremented_capacity: cancelClaim?.decremented_capacity === true,
        }
      } else {
        if (fee > 0) {
          await supabase.from("payment_audit_log").insert({
            action: "platform_fee_kept",
            payment_id: payment.id,
            details: {
              fee_amount: fee,
              reason: "customer_cancellation",
              note: `Customer self-cancelled — ₹${(fee / 100).toFixed(2)} platform fee kept, ₹${(refundAmount / 100).toFixed(2)} refunded`,
            },
          })
        }

        await supabase.from("notifications").insert({
          user_id: user.id,
          type: "refund_initiated",
          title: "Refund Initiated",
          body: `Refund of ₹${(refundAmount / 100).toFixed(2)} for "${eventInfo.title}" has been initiated. ₹${(fee / 100).toFixed(2)} booking fee is not refundable.`,
          payload: {
            event_id: eventInfo.id,
            payment_id: payment.id,
            registration_id: registration.id,
            amount: refundAmount,
            fee_kept: fee,
          },
        })

        refund = {
          initiated: true,
          amount: refundAmount,
          fee_kept: fee,
          refund_id: outcome.refund_id,
          status: outcome.refund_status,
          decremented_capacity: cancelClaim?.decremented_capacity === true,
        }
      }
    } catch (refundErr) {
      console.error("Refund failed:", refundErr)
      await supabase.from("payment_audit_log").insert({
        action: "refund_failed",
        payment_id: payment.id,
        details: { error: String(refundErr), note: "Registration cancelled and refund debt recorded — reconcile will retry the refund" },
      })
      refund = {
        initiated: false,
        reason: "failed",
        amount: refundAmount,
        status: "failed",
        decremented_capacity: cancelClaim?.decremented_capacity === true,
      }
    }

    return new Response(JSON.stringify({ success: true, refund }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})
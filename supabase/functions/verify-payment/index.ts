import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { razorpayGet } from "../_shared/razorpay.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
}

// Adopt a captured Razorpay order into a confirmed booking. Guarded by
// confirm_payment (terminal-state + event/capacity checks).
import { attemptRefund, refundRetryPlan } from "../_shared/refunds.ts"

async function processRefundLocally(paymentId: string, amount: number, reason: string) {
  const { data: payment } = await supabase
    .from("payments")
    .select("id, razorpay_payment_id, refund_attempt_count, registration_id, amount, platform_fee, organizer_share, refund_amount_due, refund_reason")
    .eq("id", paymentId)
    .single()
  if (!payment) return
  const { amount: retryAmount, reason: retryReason } = refundRetryPlan({ ...payment, amount, refund_amount_due: payment.refund_amount_due ?? amount, refund_reason: payment.refund_reason ?? reason })
  await attemptRefund(supabase, payment, retryAmount, retryReason)
}

async function confirmCapturedOrder(paymentId: string, orderId: string): Promise<string> {
  const order = await razorpayGet(`orders/${orderId}`)
  if (order.status !== "paid" || (order.amount_paid || 0) <= 0) return "awaiting"

  const payBody = await razorpayGet(`orders/${orderId}/payments`)
  const captured = payBody?.items?.find((p: any) => p.status === "captured")
  if (!captured) return "awaiting"

  // If payment was already refunded at provider, do not confirm
  if (captured.amount_refunded && captured.amount_refunded > 0) {
    return "refund_pending"
  }

  // Load payment row for amount/currency security assertion (PAY-SEC-004)
  const { data: paymentRow } = await supabase
    .from("payments")
    .select("amount, currency")
    .eq("id", paymentId)
    .single()

  if (paymentRow) {
    if (captured.amount !== paymentRow.amount || (captured.currency && captured.currency !== (paymentRow.currency || "INR"))) {
      await supabase.from("admin_alerts").insert({
        severity: "critical",
        alert_key: `direct_verify_mismatch_${paymentId}`,
        message: `Direct verification mismatch for payment ${paymentId}: expected ₹${paymentRow.amount/100} ${paymentRow.currency}, got ₹${captured.amount/100} ${captured.currency}`
      })
      await supabase.from("payments").update({
        status: "failed",
        failure_reason: "capture_amount_mismatch",
        refund_reason: "capture_amount_mismatch",
        refund_amount_due: captured.amount,
      }).eq("id", paymentId)
      try {
        await processRefundLocally(paymentId, captured.amount, "capture_amount_mismatch")
      } catch (err) {
        console.error("capture mismatch refund failed:", err)
      }
      return "refund_pending"
    }
  }

  const { data: confirmResult, error: confirmErr } = await supabase
    .rpc("confirm_payment_order", {
      p_payment_id: paymentId,
      p_razorpay_order_id: orderId,
      p_expected_amount: captured.amount,
      p_expected_currency: captured.currency || "INR",
      p_razorpay_payment_id: captured.id,
    })
  if (confirmErr) throw confirmErr
  if (confirmResult?.error) return "needs_repair"
  if (confirmResult?.action === "refund_required") {
    const reason = confirmResult?.reason || "capacity_full"
    try {
      // Ensure the full refund (including fee/GST) actually starts even if the
      // webhook is delayed. The refund claim persists the locked amount.
      const { data: paymentRow } = await supabase
        .from("payments")
        .select("amount, refund_amount_due")
        .eq("id", paymentId)
        .single()
      await processRefundLocally(
        paymentId,
        Number(paymentRow?.refund_amount_due ?? paymentRow?.amount ?? captured.amount ?? order.amount_paid),
        reason,
      )
    } catch (err) {
      console.error(`verify-payment refund failed for ${paymentId}:`, err)
    }
    return "refund_pending"
  }
  if (confirmResult?.action === "skipped") {
    return "confirmed"
  }
  return "confirmed"
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.replace("Bearer ", "")
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "verify-payment")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter)

    const { event_id } = await req.json()
    if (!event_id) return new Response(JSON.stringify({ error: "event_id is required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { data: registration } = await supabase
      .from("registrations")
      .select("id, status")
      .eq("event_id", event_id)
      .eq("user_id", user.id)
      .maybeSingle()

    if (!registration) {
      return new Response(JSON.stringify({ state: "none" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { data: payment } = await supabase
      .from("payments")
      .select("id, status, refund_status, razorpay_order_id, razorpay_payment_id, created_at")
      .eq("registration_id", registration.id)
      .is("deleted_at", null)
      .maybeSingle()

    if (!payment) {
      return new Response(JSON.stringify({ state: registration.status, registration_id: registration.id }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const paidStates = registration.status === "confirmed" || registration.status === "attended"
      ? "confirmed"
      : (payment.status === "success" ? "paid_needs_repair" : "awaiting")

    // Money captured + booking already confirmed → done.
    if (payment.status === "success" && paidStates === "confirmed") {
      return new Response(JSON.stringify({ state: "confirmed", registration_id: registration.id, payment_status: "success" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // Money captured but the booking was lost (reg pending/cancelled). We never
    // auto-heal from the client path — wallet/ledger semantics need the
    // dedicated repair RPC. Report clearly so the UI stops offering Pay.
    if (payment.status === "success") {
      return new Response(JSON.stringify({ state: "paid_needs_repair", registration_id: registration.id, payment_status: "success" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // Refund in flight / already refunded → terminal. Expose the refund
    // state so the app can show "processing / completed / failed" instead of
    // guessing, and whether rebooking is currently possible (blocked only
    // while the refund is still in flight).
    if (payment.status === "refunded") {
      const refundInFlight = payment.refund_status != null &&
        !["processed", "failed"].includes(payment.refund_status)
      return new Response(JSON.stringify({
        state: "refunded",
        registration_id: registration.id,
        payment_status: "refunded",
        refund_status: payment.refund_status ?? null,
        rebookable: !refundInFlight,
      }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // A refund was issued but the provider hasn't processed it yet, and the
    // registration is cancelled — the customer must see the in-flight state
    // (not "pending payment") so they never tap Pay into a refunding row.
    if (payment.refund_status && registration.status === "cancelled") {
      const refundInFlight = !["processed", "failed"].includes(payment.refund_status)
      return new Response(JSON.stringify({
        state: "refunded",
        registration_id: registration.id,
        payment_status: payment.status,
        refund_status: payment.refund_status,
        rebookable: !refundInFlight,
      }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // In-flight order: ask Razorpay whether the money actually landed (this is
    // the client-side cache for the webhook that may not have delivered).
    if (payment.status === "pending" && payment.razorpay_order_id) {
      const orderAge = Date.now() - new Date(payment.created_at).getTime()
      if (orderAge < 24 * 60 * 60 * 1000) {
        try {
          const state = await confirmCapturedOrder(payment.id, payment.razorpay_order_id)
          return new Response(JSON.stringify({ state, registration_id: registration.id, payment_status: state === "confirmed" ? "success" : payment.status }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        } catch (err) {
          console.error(`verify-payment Razorpay check failed for ${payment.id}:`, err)
          // Surface a distinct state instead of silently reporting "awaiting":
          // the client should know the check itself failed (provider down/network)
          // so it can retry with a clear message rather than looking "stuck".
          return new Response(JSON.stringify({ state: "provider_error", registration_id: registration.id, payment_status: payment.status }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
      }
    }

    return new Response(JSON.stringify({ state: "awaiting", registration_id: registration.id, payment_status: payment.status }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})
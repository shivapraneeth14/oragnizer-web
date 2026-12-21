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

// "Path C": before treating a pending booking as abandoned, ask RAZORPAY
// (the source of truth) whether the money actually landed. A payment that was
// captured but never confirmed must be CONFIRMED, never cancelled.
async function checkOrderStatus(orderId: string): Promise<"paid" | "open" | "failed" | "unknown"> {
  try {
    const order = await razorpayGet(`orders/${orderId}`)
    if (order.status === "paid" && (order.amount_paid || 0) > 0) return "paid"
    if (order.status === "attempted") return "open"
    return order.status === "created" ? "open" : "failed"
  } catch (_) {
    return "unknown"
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "cleanup-booking")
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
      return new Response(JSON.stringify({ success: true, cleaned: false }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (registration.status === "confirmed") {
      return new Response(JSON.stringify({ success: true, cleaned: false, reason: "confirmed" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    // Attended (checked-in) and already-cancelled registrations are immutable
    // for cleanup purposes. Without these guards an attendee could cancel their
    // own attendance, release capacity (oversell risk), and leave inconsistent
    // state (status='cancelled' while checked_in=true).
    if (registration.status === "attended") {
      return new Response(JSON.stringify({ success: true, cleaned: false, reason: "attended" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (registration.status === "cancelled") {
      return new Response(JSON.stringify({ success: true, cleaned: false, reason: "already_cancelled" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { data: payment } = await supabase
      .from("payments")
      .select("id, status, coupon_id, razorpay_order_id")
      .eq("registration_id", registration.id)
      .maybeSingle()

    if (payment && (payment.status === "pending" || payment.status === "created")) {
      const { data: activeOrder } = await supabase
        .from("payment_orders")
        .select("id, expires_at")
        .eq("payment_id", payment.id)
        .in("local_status", ["creating", "active", "provider_uncertain"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle()
      if (activeOrder && new Date(activeOrder.expires_at).getTime() > Date.now()) {
        return new Response(JSON.stringify({
          success: true, cleaned: false, reason: "reservation_active",
          expires_at: activeOrder.expires_at,
        }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }

      // Path C: the customer may have paid even though the app lost the
      // success callback. Razorpay is the source of truth - if the order is
      // paid with a captured payment, CONFIRM instead of cancelling.
      if (payment.razorpay_order_id) {
        const orderState = await checkOrderStatus(payment.razorpay_order_id)

        // Razorpay unreachable: never guess. Leave the booking pending so the
        // reconcile job (which also asks Razorpay) can resolve it. Failing here
        // would strand a possibly-captured payment.
        if (orderState === "unknown") {
          return new Response(JSON.stringify({ success: true, cleaned: false, reason: "provider_unreachable" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }

        if (orderState === "paid") {
          const payBody = await razorpayGet(`orders/${payment.razorpay_order_id}/payments`).catch(() => null)
          const captured = payBody?.items?.find((p: any) => p.status === "captured")
          if (captured) {
            const { error: updateErr } = await supabase.from("payments").update({
              razorpay_payment_id: captured.id,
            }).eq("id", payment.id)
            if (updateErr) throw updateErr

            const { data: confirmResult, error: confirmErr } = await supabase
              .rpc("confirm_payment_order", {
                p_payment_id: payment.id,
                p_razorpay_order_id: payment.razorpay_order_id,
                p_expected_amount: captured.amount,
                p_expected_currency: captured.currency || "INR",
                p_razorpay_payment_id: captured.id,
              })

            if (!confirmErr && confirmResult?.action === "confirmed") {
              await supabase.from("payment_audit_log").insert({
                action: "booking_reconciled",
                details: {
                  event_id,
                  registration_id: registration.id,
                  payment_id: payment.id,
                  note: "Order was already paid - confirmed instead of cancelled (Path C)",
                },
              })
              return new Response(JSON.stringify({ success: true, cleaned: false, reconciled: true }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
            }
            if (!confirmErr && confirmResult?.action === "refund_required") {
              // Capacity full or event cancelled - never cancel a PAID
              // booking silently; the webhook auto-refund path covers it.
              return new Response(JSON.stringify({ success: true, cleaned: false, reconciled: "refund_required" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
            }
          }

          // The order is PAID at Razorpay but we could not finalise it right
          // now (no captured payment visible, or the RPC did not confirm).
          // Never cancel a paid booking — leave it for the reconcile job.
          return new Response(JSON.stringify({ success: true, cleaned: false, reason: "paid_not_confirmed" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }

        // orderState === "open" | "failed": genuinely unpaid — safe to clean up.
      }

      const { error: payErr } = await supabase
        .from("payments")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", payment.id)
      if (payErr) {
        console.error("Failed to mark payment failed:", payErr)
        return new Response(JSON.stringify({ error: "Failed to clean up booking. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }

      // Release any expired order-linked coupon reservation and capacity hold
      // through the single central expiry transaction.
      await supabase.rpc("expire_checkout_reservations", { p_limit: 100 })
    }

    const { error: regErr } = await supabase
      .from("registrations")
      .update({ status: "cancelled", hold_expires_at: null, deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", registration.id)
    if (regErr) {
      console.error("Failed to cancel registration:", regErr)
      return new Response(JSON.stringify({ error: "Failed to clean up booking. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    try {
      await supabase.rpc("release_ticket_capacity", { p_registration_id: registration.id })
    } catch { /* best-effort */ }

    await supabase.from("payment_audit_log").insert({
      action: "booking_cleaned_up",
      details: {
        event_id,
        registration_id: registration.id,
        payment_id: payment?.id,
      },
    })

    return new Response(JSON.stringify({ success: true, cleaned: true }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})

import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { checkOpenOrders } from "../_shared/checkout-settlement.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authUnavailable(authError)) return new Response(JSON.stringify({ error: AUTH_UNAVAILABLE_MESSAGE }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (authError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "cleanup-booking")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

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
      // success callback. Razorpay decides; a paid booking is never cancelled.
      const outcome = await checkOpenOrders(supabase, payment.id)
      const answer = (extra: Record<string, unknown>) =>
        new Response(JSON.stringify({ success: true, cleaned: false, ...extra }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
      if (outcome?.state === "confirmed" || outcome?.state === "already_confirmed") {
        await supabase.from("payment_audit_log").insert({
          action: "booking_reconciled",
          payment_id: payment.id,
          details: { event_id, registration_id: registration.id, note: "Order was already paid - confirmed instead of cancelled (Path C)" },
        })
        return answer({ reconciled: true })
      }
      if (outcome?.state === "refund") return answer({ reconciled: "refund_required" })
      if (outcome?.state === "inflight") return answer({ reason: "payment_in_progress", expires_at: outcome.until })
      if (outcome?.state === "unreachable") return answer({ reason: "provider_unreachable" })
      if (outcome?.state === "manual") return answer({ reason: "paid_not_confirmed" })
    }

    // One locked transaction closes the seat, coupon, order and payment. It does
    // nothing if a newer checkout or a confirmation got there first.
    const { data: closed, error: closeErr } = await supabase.rpc("abandon_unstarted_checkout", { p_registration_id: registration.id })
    if (closeErr) {
      console.error("Failed to close checkout:", closeErr)
      return new Response(JSON.stringify({ error: "Failed to clean up booking. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    if (!closed?.released) {
      return new Response(JSON.stringify({ success: true, cleaned: false, reason: "nothing_to_clean" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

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

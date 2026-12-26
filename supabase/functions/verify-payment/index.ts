import { getCorsHeaders } from "../_shared/cors.ts"
import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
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
    if (!authHeader) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.replace("Bearer ", "")
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authUnavailable(authError)) return new Response(JSON.stringify({ error: AUTH_UNAVAILABLE_MESSAGE }), { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (authError || !user) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "verify-payment")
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
      return new Response(JSON.stringify({ state: "none" }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { data: payment } = await supabase
      .from("payments")
      .select("id, status, refund_status, refund_reason, refund_amount_due, razorpay_payment_id")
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

    // Ask Razorpay about every order that could still collect money, including
    // expired and replaced ones: the webhook may not have been delivered.
    const reply = (extra: Record<string, unknown>) =>
      new Response(JSON.stringify({ registration_id: registration.id, payment_status: payment.status, ...extra }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    const refunding = { state: "refunded", refund_status: payment.refund_status ?? null, rebookable: false }

    if (payment.status === "failed" && (payment.refund_reason || Number(payment.refund_amount_due ?? 0) > 0)
        && payment.refund_status !== "processed") {
      return reply(refunding)
    }

    let outcome
    try {
      outcome = await checkOpenOrders(supabase, payment.id)
    } catch (err) {
      console.error(`verify-payment Razorpay check failed for ${payment.id}:`, err)
      return reply({ state: "provider_error" })
    }
    switch (outcome?.state) {
      case "confirmed":
      case "already_confirmed":
        return reply({ state: "confirmed", payment_status: "success" })
      case "refund":
        return reply(refunding)
      case "unreachable":
        return reply({ state: "provider_error" })
      case "manual":
        return reply({ state: "needs_repair" })
    }

    const { data: latest } = await supabase.from("payments").select("status").eq("id", payment.id).maybeSingle()
    if (latest?.status === "failed") {
      // Closed without payment: the customer may start again.
      return reply({ state: "none", reason: "checkout_expired", payment_status: "failed", rebookable: true })
    }

    // Razorpay says nobody has paid yet. While the hold lasts the customer may
    // go back to the same checkout; create-payment checks Razorpay once more.
    if (outcome?.state === "unpaid") {
      const { data: open } = await supabase.from("payment_orders").select("expires_at")
        .eq("payment_id", payment.id).eq("local_status", "active").gt("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false }).limit(1).maybeSingle()
      if (open) return reply({ state: "awaiting", can_continue: true, expires_at: open.expires_at })
    }
    return reply({ state: "awaiting" })
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})
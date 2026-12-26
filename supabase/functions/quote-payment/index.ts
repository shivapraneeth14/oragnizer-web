import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import {
  CouponValidationError,
  calculatePricing,
  getPricingConfig,
  presentQuote,
  resolveCouponForEvent,
} from "../_shared/coupons.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))


function jsonBase(body: unknown, status = 200, corsHeaders: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  const json = (body: unknown, status = 200) => jsonBase(body, status, corsHeaders)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Please sign in to continue." }, 401)
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.slice(7))
    if (authUnavailable(authError)) return json({ error: AUTH_UNAVAILABLE_MESSAGE }, 503)
    if (authError || !user) return json({ error: "Your session has expired. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "quote-payment")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null)
    const eventId = typeof body?.event_id === "string" ? body.event_id : null
    const couponCode = typeof body?.coupon_code === "string" ? body.coupon_code.trim() : ""
    if (!eventId) return json({ error: "Event is required to calculate the price." }, 400)

    const { data: event, error: eventErr } = await supabase
      .from("events")
      .select("id, price, status, deleted_at, start_date, end_date, community_id, communities!inner(commission_percent)")
      .eq("id", eventId)
      .maybeSingle()
    if (eventErr) throw eventErr
    if (!event) return json({ error: "This event could not be found." }, 404)
    if (event.deleted_at || event.status !== "published") {
      return json({ error: "This event is not available for booking." }, 410)
    }
    if (new Date(event.end_date ?? event.start_date).getTime() < Date.now()) {
      return json({ error: "This event has already ended." }, 410)
    }
    if (Number(event.price) <= 0) {
      return json({ error: "Free events do not require a coupon or online payment." }, 400)
    }

    const communityRel = Array.isArray(event.communities) ? event.communities[0] : event.communities

    // A customer retrying the SAME live checkout keeps its locked snapshot,
    // even if the coupon was paused/archived, edited, or now hits a limit.
    const { data: registration } = await supabase
      .from("registrations").select("id").eq("event_id", eventId).eq("user_id", user.id).maybeSingle()
    if (registration) {
      const { data: payment } = await supabase
        .from("payments").select("id").eq("registration_id", registration.id).maybeSingle()
      if (payment) {
        const normalizedCode = couponCode.toUpperCase()
        let orderQuery = supabase
          .from("payment_orders")
          .select("*")
          .eq("payment_id", payment.id)
          .in("local_status", ["creating", "active"])
          .gt("expires_at", new Date().toISOString())
          .order("created_at", { ascending: false })
          .limit(1)
        if (normalizedCode) {
          orderQuery = orderQuery.eq("coupon_code_snapshot", normalizedCode)
        } else {
          orderQuery = orderQuery.is("coupon_id", null)
        }
        const { data: lockedOrder } = await orderQuery.maybeSingle()
        if (lockedOrder) {
          const snapshot = {
            base_ticket_amount: Number(lockedOrder.base_ticket_amount),
            discount_amount: Number(lockedOrder.discount_amount),
            customer_ticket_amount: Number(lockedOrder.customer_ticket_amount),
            platform_fee_net: Number(lockedOrder.platform_fee_net),
            platform_fee_gst: Number(lockedOrder.platform_fee_gst),
            platform_fee: Number(lockedOrder.platform_fee),
            organizer_share: Number(lockedOrder.organizer_share),
            platform_coupon_cost: Number(lockedOrder.platform_coupon_cost),
            amount: Number(lockedOrder.amount),
            gst_percent: 0,
            commission_percent: Number(lockedOrder.commission_percent ?? communityRel?.commission_percent ?? 6),
            coupon: lockedOrder.coupon_id ? {
              id: lockedOrder.coupon_id,
              code: String(lockedOrder.coupon_code_snapshot ?? ""),
              discount_type: "flat" as const,
              discount_value: Number(lockedOrder.discount_amount),
              max_discount_amount: null,
              min_ticket_amount: 0,
              funding_source: lockedOrder.coupon_funding_source,
              creator_type: lockedOrder.coupon_funding_source === "platform" ? "admin" as const : "organizer" as const,
            } : null,
          }
          return json({
            ok: true,
            quote: {
              ...presentQuote(snapshot, registration.id, lockedOrder.id),
              locked_existing_order: true,
              locked_until: lockedOrder.expires_at,
            },
          })
        }
      }
    }

    const cfg = await getPricingConfig(supabase)
    let coupon = null
    if (couponCode) {
      if (!cfg.coupons_enabled) {
        return json({ error: "Coupons are temporarily unavailable. Please try again later.", code: "coupons_disabled" }, 400)
      }
      coupon = await resolveCouponForEvent(supabase, couponCode, eventId, event.community_id)

      const { count: totalUsage, error: totalErr } = await supabase
        .from("coupon_redemptions")
        .select("id", { count: "exact", head: true })
        .eq("coupon_id", coupon.id)
        .in("status", ["reserved", "redeemed", "refunded"])
      if (totalErr) throw new Error("We could not check this coupon right now. Please try again.")
      if (coupon.max_uses != null && (totalUsage ?? 0) >= coupon.max_uses) {
        return json({ error: "This coupon has reached its usage limit.", code: "coupon_exhausted" }, 400)
      }
      if (coupon.max_uses_per_user != null) {
        const { count: userUsage, error: userErr } = await supabase
          .from("coupon_redemptions")
          .select("id", { count: "exact", head: true })
          .eq("coupon_id", coupon.id)
          .eq("user_id", user.id)
          .in("status", ["reserved", "redeemed", "refunded"])
        if (userErr) throw new Error("We could not check this coupon right now. Please try again.")
        if ((userUsage ?? 0) >= coupon.max_uses_per_user) {
          return json({ error: "You have already used this coupon the maximum number of times.", code: "coupon_user_limit" }, 400)
        }
      }
    }

    const commission = communityRel?.commission_percent ?? 6
    const snapshot = calculatePricing({
      baseTicket: Number(event.price),
      commissionPercent: commission,
      gstPercent: cfg.gst_percent,
      coupon,
    })

    return json({ ok: true, quote: { ...presentQuote(snapshot), locked_existing_order: false } })
  } catch (err) {
    if (err instanceof CouponValidationError) {
      return json({ error: err.message, code: err.code }, err.status)
    }
    console.error("quote-payment failed:", err)
    return json({ error: "We could not calculate the price right now. Please try again." }, 500)
  }
})

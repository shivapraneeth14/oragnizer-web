import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { MIN_PAYABLE_AMOUNT_PAISE, platformFeeForTicket } from "./fees.ts"

export interface PricingConfig {
  gst_percent: number
  checkout_hold_seconds: number
  coupons_enabled: boolean
}

export interface CouponPricingInput {
  id: string
  code: string
  discount_type: "percentage" | "flat"
  discount_value: number
  max_discount_amount: number | null
  min_ticket_amount: number
  max_uses?: number | null
  max_uses_per_user?: number | null
  status?: "active" | "paused" | "archived"
  valid_from?: string | null
  valid_until?: string | null
  funding_source: "platform" | "organizer"
  creator_type: "admin" | "organizer"
}

export interface PricingSnapshot {
  base_ticket_amount: number
  discount_amount: number
  customer_ticket_amount: number
  platform_fee_net: number
  platform_fee_gst: number
  platform_fee: number
  organizer_share: number
  platform_coupon_cost: number
  amount: number
  gst_percent: number
  commission_percent: number
  coupon: CouponPricingInput | null
}

export class CouponValidationError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = "CouponValidationError"
    this.code = code
    this.status = status
  }
}

export async function getPricingConfig(supabase: SupabaseClient): Promise<PricingConfig> {
  const { data, error } = await supabase
    .from("platform_pricing_config")
    .select("gst_percent, checkout_hold_seconds, coupons_enabled")
    .eq("id", true)
    .maybeSingle()
  if (error) throw new Error("Pricing configuration could not be loaded. Please try again.")
  if (!data) throw new Error("Pricing configuration is unavailable.")
  return {
    gst_percent: Number(data.gst_percent ?? 0),
    checkout_hold_seconds: Number(data.checkout_hold_seconds ?? 600),
    coupons_enabled: Boolean(data.coupons_enabled),
  }
}

export function calculateDiscount(
  baseTicket: number,
  platformFeeTotal: number,
  coupon: Pick<CouponPricingInput, "discount_type" | "discount_value" | "max_discount_amount">,
): number {
  let raw = coupon.discount_type === "percentage"
    ? Math.floor((baseTicket * Number(coupon.discount_value)) / 100)
    : Math.trunc(Number(coupon.discount_value))
  if (coupon.max_discount_amount != null) {
    raw = Math.min(raw, Math.max(0, Number(coupon.max_discount_amount)))
  }
  // Up to 100% of the ticket; only the provider's ₹1 minimum charge can cap it.
  const maxSafe = Math.min(baseTicket, baseTicket + platformFeeTotal - MIN_PAYABLE_AMOUNT_PAISE)
  return Math.max(0, Math.min(raw, maxSafe))
}

export function calculatePricing(input: {
  baseTicket: number
  commissionPercent: number | null | undefined
  gstPercent: number
  coupon?: CouponPricingInput | null
}): PricingSnapshot {
  const base = Math.max(0, Math.trunc(input.baseTicket))
  if (base <= 0) throw new CouponValidationError("free_event", "Free events do not use coupons.", 400)
  const fee = platformFeeForTicket(base, input.commissionPercent, input.gstPercent)
  if (base + fee.total < MIN_PAYABLE_AMOUNT_PAISE) {
    throw new CouponValidationError(
      "below_minimum_payment",
      "This event cannot be paid online because the payable amount is below the minimum payment amount.",
      400,
    )
  }

  const coupon = input.coupon ?? null
  let discount = 0
  if (coupon) {
    if (base < Number(coupon.min_ticket_amount ?? 0)) {
      throw new CouponValidationError(
        "coupon_min_ticket",
        "This coupon requires a higher ticket price.",
        400,
      )
    }
    discount = calculateDiscount(base, fee.total, coupon)
    if (discount <= 0) {
      throw new CouponValidationError(
        "coupon_no_discount",
        "This coupon cannot be applied to this ticket.",
        400,
      )
    }
  }

  const customerTicket = base - discount
  const funding = coupon?.funding_source ?? null
  const organizerShare = funding === "platform" ? base : customerTicket
  const promoCost = funding === "platform" ? discount : 0
  const amount = customerTicket + fee.total
  if (amount < MIN_PAYABLE_AMOUNT_PAISE) {
    throw new CouponValidationError(
      "below_minimum_payment",
      "The payable amount is below the minimum payment amount.",
      400,
    )
  }

  return {
    base_ticket_amount: base,
    discount_amount: discount,
    customer_ticket_amount: customerTicket,
    platform_fee_net: fee.net,
    platform_fee_gst: fee.gst,
    platform_fee: fee.total,
    organizer_share: organizerShare,
    platform_coupon_cost: promoCost,
    amount,
    gst_percent: input.gstPercent,
    commission_percent: Number(input.commissionPercent ?? 6),
    coupon,
  }
}

export async function resolveCouponForEvent(
  supabase: SupabaseClient,
  rawCode: string,
  eventId: string,
  communityId: string,
  options: { allowInactiveForReuse?: boolean } = {},
): Promise<CouponPricingInput> {
  const code = String(rawCode ?? "").trim().toUpperCase()
  if (!code) throw new CouponValidationError("invalid_code", "Enter a coupon code.", 400)

  const { data: coupon, error } = await supabase
    .from("coupons")
    .select("id, code, description, discount_type, discount_value, max_discount_amount, min_ticket_amount, max_uses, max_uses_per_user, valid_from, valid_until, status, funding_source, creator_type")
    .eq("code", code)
    .order("status", { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error("We could not check this coupon right now. Please try again.")
  if (!coupon) throw new CouponValidationError("coupon_invalid", "That coupon code is not valid.", 400)
  if (!options.allowInactiveForReuse) {
    if (coupon.status === "archived") throw new CouponValidationError("coupon_inactive", "This coupon has been archived.", 400)
    if (coupon.status !== "active") throw new CouponValidationError("coupon_inactive", "This coupon is currently paused.", 400)

    const now = Date.now()
    if (coupon.valid_from && new Date(coupon.valid_from).getTime() > now) {
      throw new CouponValidationError("coupon_not_started", "This coupon is not active yet.", 400)
    }
    if (coupon.valid_until && new Date(coupon.valid_until).getTime() < now) {
      throw new CouponValidationError("coupon_expired", "This coupon has expired.", 400)
    }
  }

  const { data: scopes, error: scopeErr } = await supabase
    .from("coupon_scopes")
    .select("scope_type, community_id, event_id")
    .eq("coupon_id", coupon.id)
  if (scopeErr) throw new Error("We could not check this coupon right now. Please try again.")
  const applicable = (scopes ?? []).some((s) =>
    s.scope_type === "global" ||
    (s.scope_type === "community" && s.community_id === communityId) ||
    (s.scope_type === "event" && s.event_id === eventId && s.community_id === communityId)
  )
  if (!applicable) {
    throw new CouponValidationError("coupon_scope_mismatch", "This coupon is not valid for this event.", 400)
  }

  return {
    id: coupon.id,
    code: coupon.code,
    discount_type: coupon.discount_type,
    discount_value: Number(coupon.discount_value),
    max_discount_amount: coupon.max_discount_amount,
    min_ticket_amount: Number(coupon.min_ticket_amount ?? 0),
    max_uses: coupon.max_uses != null ? Number(coupon.max_uses) : null,
    max_uses_per_user: coupon.max_uses_per_user != null ? Number(coupon.max_uses_per_user) : null,
    status: coupon.status,
    valid_from: coupon.valid_from,
    valid_until: coupon.valid_until,
    funding_source: coupon.funding_source,
    creator_type: coupon.creator_type,
  }
}

/** Shape returned to every client. No client ever calculates authoritative money. */
export function presentQuote(snapshot: PricingSnapshot, registrationId?: string, orderId?: string) {
  return {
    registration_id: registrationId,
    payment_order_id: orderId,
    base_ticket_price: snapshot.base_ticket_amount,
    ticket_price: snapshot.base_ticket_amount,
    discount_amount: snapshot.discount_amount,
    customer_ticket_price: snapshot.customer_ticket_amount,
    platform_fee_net: snapshot.platform_fee_net,
    platform_fee_gst: snapshot.platform_fee_gst,
    platform_fee: snapshot.platform_fee,
    total_payable: snapshot.amount,
    amount: snapshot.amount,
    organizer_share: snapshot.organizer_share,
    platform_coupon_cost: snapshot.platform_coupon_cost,
    coupon_applied: snapshot.coupon != null,
    coupon_code: snapshot.coupon?.code ?? null,
    coupon_funding_source: snapshot.coupon?.funding_source ?? null,
    gst_percent: snapshot.gst_percent,
    commission_percent: snapshot.commission_percent,
  }
}

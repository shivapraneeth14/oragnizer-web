import { supabase } from "../supabase"

export interface CouponScope {
  scope_type: "global" | "community" | "event"
  community_id: string | null
  event_id: string | null
}

export interface CouponRow {
  id: string
  code: string
  description: string | null
  discount_type: "percentage" | "flat"
  discount_value: number
  valid_from: string
  valid_until: string | null
  max_uses: number | null
  max_uses_per_user: number | null
  max_discount_amount: number | null
  min_ticket_amount: number
  creator_type: "admin" | "organizer"
  funding_source: "platform" | "organizer"
  status: "active" | "paused" | "archived"
  first_reserved_at: string | null
  created_at: string
  updated_at: string
  scopes?: Array<{ scope_type: string; community_id: string | null; event_id: string | null; community_name?: string | null; event_title?: string | null; event_deleted?: boolean }>
  usage?: { reserved: number; redeemed: number; refunded: number; released: number }
  promo?: { promo_cost: number; promo_reversed: number }
}

export interface CouponOptionCommunity {
  id: string
  name: string
  /** False when this person may only manage coupons for some of its events. */
  whole_community?: boolean
}

export interface CouponOptionEvent {
  id: string
  title: string
  community_id: string
  status: string
  price: number
  commission_percent?: number
  gst_percent?: number
  start_date: string | null
}

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("admin-coupons", { body })
  if (error) {
    let message = "We could not complete that coupon request. Please try again."
    try {
      const ctx = (error as { context?: Response }).context
      if (ctx) {
        const parsed = await ctx.clone().json()
        if (parsed?.error) message = String(parsed.error)
      }
    } catch {
      // Keep the readable fallback message.
    }
    throw new Error(message)
  }
  if (data?.error) throw new Error(String(data.error))
  return data as T
}

export function listCoupons() {
  return invoke<{ ok: true; coupons: CouponRow[] }>({ action: "list" })
}

export function couponOptions() {
  return invoke<{ ok: true; communities: CouponOptionCommunity[]; events: CouponOptionEvent[] }>({ action: "options" })
}

export function saveCoupon(input: { coupon_id?: string | null; coupon: Record<string, unknown>; scopes: CouponScope[] }) {
  return invoke<{ ok: true; coupon: CouponRow }>({ action: "save", ...input })
}

export function setCouponStatus(couponId: string, status: "active" | "paused" | "archived") {
  return invoke<{ ok: true; status: string }>({ action: "set_status", coupon_id: couponId, status })
}

export function couponDetail(couponId: string) {
  return invoke<{
    ok: true
    coupon: CouponRow
    scopes: Array<{ id: string; scope_type: string; community_id: string | null; event_id: string | null }>
    redemptions: Array<Record<string, unknown>>
    audit: Array<Record<string, unknown>>
  }>({ action: "detail", coupon_id: couponId })
}

import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { recordAlert } from "./alerts.ts"
import { razorpayGet } from "./razorpay.ts"
import { recordProviderRefund } from "./provider-refunds.ts"

// LED-3: a refund made outside this system (the Razorpay Dashboard) leaves the
// customer with their money and a valid ticket, and the organizer with the sale.
// Nothing here may guess which of the two is right, so an admin is told.

export interface ProviderRefundEntity {
  id: string
  payment_id?: string | null
  amount?: number | null
  status?: string | null
  created_at?: number | null
}

const DEAD = new Set(["failed", "cancelled", "reversed"])
const TITLE = "A refund was made at Razorpay outside Chigzo"

async function isKnown(supabase: SupabaseClient, refundId: string): Promise<boolean> {
  for (const table of ["payment_refund_history", "payments"]) {
    const { data, error } = await supabase.from(table).select("id").eq("razorpay_refund_id", refundId).limit(1)
    if (error) throw error
    if (data?.length) return true
  }
  // One alert per refund, for ever: a resolved one must not come back.
  const { data, error } = await supabase.from("admin_alerts").select("id").eq("details->>dedupe_key", refundId).limit(1)
  if (error) throw error
  return Boolean(data?.length)
}

/** Alerts once about a refund this system has no record of. Returns true if it did. */
export async function reportUnexpectedRefund(supabase: SupabaseClient, refund: ProviderRefundEntity): Promise<boolean> {
  if (!refund?.id?.startsWith("rfnd_") || !refund.payment_id || DEAD.has(String(refund.status ?? ""))) return false
  if (await isKnown(supabase, refund.id)) return false

  // Payments of another environment or product on the same account are not ours.
  const { data: sale, error } = await supabase
    .from("payment_sales")
    .select("payment_id, registration_id, event_id, community_id, customer_ticket_amount, events(title)")
    .eq("razorpay_payment_id", refund.payment_id)
    .maybeSingle()
  if (error) throw error
  if (!sale) return false
  const { data: payment, error: payErr } = await supabase
    .from("payments").select("status, razorpay_payment_id").eq("id", sale.payment_id).maybeSingle()
  if (payErr) throw payErr
  const stillSold = payment?.status === "success" && payment.razorpay_payment_id === refund.payment_id

  await recordAlert(supabase, {
    severity: "critical",
    category: "payment",
    title: TITLE,
    dedupeKey: refund.id,
    details: {
      razorpay_refund_id: refund.id,
      razorpay_payment_id: refund.payment_id,
      refunded: Number(refund.amount ?? 0),
      ticket_price_paid: sale.customer_ticket_amount,
      // deno-lint-ignore no-explicit-any
      event: (sale as any).events?.title ?? null,
      event_id: sale.event_id,
      community_id: sale.community_id,
      registration_id: sale.registration_id,
      payment_id: sale.payment_id,
      ...(stillSold ? { action: "record_refund" } : {}),
      hint: stillSold
        ? "The ticket is still valid. Cancel it to match (only an unpaid remainder is sent), or keep it and let Chigzo bear the refund. Payouts of this event wait until then."
        : "This booking was already refunded, so the customer may have been paid twice.",
    },
  })
  return true
}

/** Records the movement, then tells an admin when nothing here explains it. */
export async function recordAndReport(supabase: SupabaseClient, refund: ProviderRefundEntity): Promise<boolean> {
  const r = await recordProviderRefund(supabase, refund)
  return (r?.unresolved || Number(r?.excess ?? 0) > 0) ? await reportUnexpectedRefund(supabase, refund) : false
}

/** Closes the alert once the refund has been recorded against the booking. */
export async function closeUnexpectedRefundAlert(supabase: SupabaseClient, refundId: string): Promise<void> {
  try {
    await supabase.from("admin_alerts")
      .update({ status: "resolved", resolved_at: new Date().toISOString() })
      .eq("details->>dedupe_key", refundId).eq("title", TITLE).neq("status", "resolved")
  } catch (err) {
    console.error("[refund] could not close the alert for", refundId, err)
  }
}

/** Finds refunds whose webhook never arrived. Recent ones may still be ours in flight. */
export async function sweepUnexpectedRefunds(supabase: SupabaseClient, now = Date.now()): Promise<number> {
  const from = Math.floor(now / 1000) - 3 * 24 * 3600
  let found = 0
  for (let skip = 0; skip < 1000; skip += 100) {
    const page = await razorpayGet<{ items?: ProviderRefundEntity[] }>(`refunds?count=100&skip=${skip}&from=${from}`)
    const items = page?.items ?? []
    for (const r of items) {
      if (Number(r.created_at ?? 0) * 1000 > now - 3 * 60_000) continue
      if (await recordAndReport(supabase, r)) found++
    }
    if (items.length < 100) break
  }
  return found
}

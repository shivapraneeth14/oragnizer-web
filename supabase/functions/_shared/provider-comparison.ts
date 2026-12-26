import { razorpayGet } from "./razorpay.ts"
import { type ProviderRefundEntity } from "./provider-refunds.ts"
import { recordAndReport } from "./unexpected-refunds.ts"

// LED 14, REC 1: what Razorpay still holds of each payment against the journal.
// A difference is first explained by reading the payment's refunds; what is left is an alert.

interface ProviderPayment { id: string; order_id?: string | null; amount: number; amount_refunded?: number | null; status?: string; captured?: boolean; created_at?: number }
const DAY = 24 * 3600
const GRACE = 15 * 60 // a payment this young may still be on its way through the webhook

// deno-lint-ignore no-explicit-any
export async function comparePayments(supabase: any, now = Date.now()): Promise<{ compared: number; different: number }> {
  const at = Math.floor(now / 1000)
  const seen = new Map<string, ProviderPayment>()
  for (let skip = 0; skip < 1000; skip += 100) {
    const page = await razorpayGet<{ items?: ProviderPayment[] }>(`payments?count=100&skip=${skip}&from=${at - 3 * DAY}&to=${at - GRACE}`)
    const items = page?.items ?? []
    for (const p of items) seen.set(p.id, p)
    if (items.length < 100) break
  }
  const { data: older, error } = await supabase.rpc("list_payments_to_compare", { p_limit: 25 })
  if (error) throw error
  const queue = (older ?? []).map((r: { razorpay_payment_id: string }) => r.razorpay_payment_id).filter((id: string) => !seen.has(id))
  const read = async (id: string) => { seen.set(id, await razorpayGet<ProviderPayment>(`payments/${id}`)) }
  await Promise.all(Array.from({ length: 5 }, async () => {
    // One payment that cannot be read must not stop the others; it stays first in line.
    for (let id = queue.shift(); id; id = queue.shift()) await read(id).catch((e) => console.error("[compare]", id, e))
  }))

  const compare = async (ids: string[], final: boolean) => {
    const items = ids.map((id) => seen.get(id)!).filter((p) => p.status === "captured" || p.status === "refunded")
      .map((p) => ({ id: p.id, order_id: p.order_id ?? null, amount: p.amount, refunded: p.amount_refunded ?? 0 }))
    if (items.length === 0) return { compared: 0, different: [] as { id: string }[] }
    const { data, error } = await supabase.rpc("compare_provider_payments", { p_items: items, p_final: final })
    if (error) throw error
    return data as { compared: number; different: { id: string }[] }
  }
  const first = await compare([...seen.keys()], false)
  const settled: string[] = []
  for (const { id } of first.different) {
    const refunds = (await razorpayGet<{ items?: ProviderRefundEntity[] }>(`payments/${id}/refunds`))?.items ?? []
    for (const r of refunds) await recordAndReport(supabase, { ...r, payment_id: id })
    await read(id)
    // Money of a refund still on its way is not in the journal yet, and need not be.
    if (!refunds.some((r) => !["processed", "failed", "cancelled", "reversed"].includes(String(r.status)))) settled.push(id)
  }
  const last = await compare(settled, true)
  return { compared: first.compared, different: last.different.length }
}

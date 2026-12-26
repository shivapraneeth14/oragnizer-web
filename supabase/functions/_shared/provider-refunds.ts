import { razorpayGet, razorpayPost } from "./razorpay.ts"

// One refund as Razorpay reports it, recorded in the journal under its own id.
// Safe to repeat: the database posts only what it does not hold yet.

export interface ProviderRefundEntity {
  id: string
  payment_id?: string | null
  amount?: number | null
  status?: string | null
}
const DEAD = new Set(["failed", "cancelled", "reversed"])
const stateOf = (s: unknown) => s === "processed" ? "processed" : DEAD.has(String(s ?? "")) ? "failed" : "pending"

// deno-lint-ignore no-explicit-any
export async function recordProviderRefund(supabase: any, refund: ProviderRefundEntity): Promise<any> {
  if (!refund?.id?.startsWith("rfnd_") || !refund.payment_id || !(Number(refund.amount) > 0)) return null
  const save = async (r: ProviderRefundEntity, verified: boolean) => {
    const { data, error } = await supabase.rpc("record_provider_refund", {
      p_refund_id: refund.id, p_capture: refund.payment_id, p_amount: Number(refund.amount), p_status: stateOf(r.status), p_verified: verified,
    })
    if (error) throw error
    if (data?.error) throw new Error(data.error)
    return data
  }
  const data = await save(refund, false)
  if (!data?.needs_verification) return data
  // A completed refund reads as failed. Only Razorpay's own current answer may
  // reopen it: the notice may be old (REF 17).
  const now = await razorpayGet<ProviderRefundEntity>(`refunds/${refund.id}`)
  return DEAD.has(String(now?.status ?? "")) ? await save(now, true) : data
}

/** Sends again a refund that came back after the customer had booked again. */
// deno-lint-ignore no-explicit-any
export async function resendReturnedRefunds(supabase: any): Promise<number> {
  const owedNow = async () => {
    const { data, error } = await supabase.rpc("list_returned_refunds_owed")
    if (error) throw error
    return (data ?? []) as Array<{ razorpay_payment_id: string; owed: number; attempt: number }>
  }
  let sent = 0
  for (const { razorpay_payment_id: capture } of await owedNow()) {
    const listed = await razorpayGet<{ items?: ProviderRefundEntity[] }>(`payments/${capture}/refunds`)
    const items = listed?.items ?? []
    for (const r of items) await recordProviderRefund(supabase, { ...r, payment_id: capture })
    if (items.some((r) => stateOf(r.status) === "pending")) continue
    const row = (await owedNow()).find((r) => r.razorpay_payment_id === capture)
    if (!row) continue
    const refund = await razorpayPost<ProviderRefundEntity>(`payments/${capture}/refund`, { amount: Number(row.owed) },
      { idempotencyKey: `ret_${capture}_${row.attempt}_${row.owed}` })
    await recordProviderRefund(supabase, { ...refund, payment_id: capture })
    sent++
  }
  return sent
}

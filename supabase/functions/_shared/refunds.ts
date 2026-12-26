import { razorpayGet, razorpayPost, RazorpayUncertainOutcomeError, RazorpayClientError } from "./razorpay.ts"

import { recordAlert } from "./alerts.ts"
import { closeUnexpectedRefundAlert } from "./unexpected-refunds.ts"
import { recordProviderRefund } from "./provider-refunds.ts"

export { razorpayGet, razorpayPost, RazorpayUncertainOutcomeError, RazorpayClientError }

// Razorpay refund entity status -> our payments.refund_status domain.
// 'queued' is preserved (a provider-accepted refud awaiting processing) so the
// reconcile job's queued-sync path treats it as "accepted — sync, never
// re-issue"; claims also treat pending/queued as already refunded.
export function mapRefundStatus(status: string | undefined): string {
  switch (status) {
    case "processed":
      return "processed"
    case "pending":
      return "pending"
    case "queued":
    case "created":
      return "queued"
    case "initiated":
      return "pending"
    case "failed":
    case "reversed":
    case "cancelled":
      return "failed"
    default:
      return "pending"
  }
}



interface ProviderRefund {
  id: string
  status?: string
  amount?: number
}

// A refund in these states never moved money to the customer, so it must not
// be mistaken for an already-issued refund; retrying is the correct action.
const DEAD_REFUND_STATUSES = new Set(["failed", "cancelled", "reversed"])

export async function fetchProviderRefunds(razorpayPaymentId: string): Promise<ProviderRefund[]> {
  const body = await razorpayGet(`payments/${razorpayPaymentId}/refunds`)
  return body?.items ?? []
}

// Everything Razorpay has already sent back for this capture, whoever started it.
// `refund` is one that is still on its way, if any: the whole is not complete before it is.
export interface SentSoFar { refund: ProviderRefund | null; total: number; live?: ProviderRefund[] }
export function sentSoFar(items: ProviderRefund[]): SentSoFar {
  const live = items.filter((r) => !DEAD_REFUND_STATUSES.has(String(r.status ?? "")))
  return {
    refund: live.find((r) => mapRefundStatus(r.status) !== "processed") ?? live[0] ?? null,
    total: live.reduce((sum, r) => sum + Number(r.amount ?? 0), 0),
    live,
  }
}

// Best-effort provider lookup used after a failed refund POST, when the
// original error matters more than the lookup error.
export async function sentSoFarOrNothing(razorpayPaymentId: string): Promise<SentSoFar> {
  try {
    return sentSoFar(await fetchProviderRefunds(razorpayPaymentId))
  } catch {
    return { refund: null, total: 0 }
  }
}

export interface RefundOutcome {
  status: "issued" | "already_refunded" | "conflict"
  refund_id?: string | null
  refund_status?: string | null
  amount?: number
  attempt?: number
  // True when a retry found a refund the provider had already accepted and
  // recorded it instead of issuing a second one.
  recovered?: boolean
}

// --- Refund-amount policy -----------------------------------------------------
// Business rule, applied identically by every call site, retry and reconcile
// pass:
//   booking confirmed (organizer_share IS SET) -> refund the ticket price only;
//     the platform fee is NEVER refunded. Applies to customer self-cancel,
//     organizer event-cancellation, and organizer-initiated refunds.
//   booking never confirmed (organizer_share NULL) -> refund the FULL amount
//     (platform fee included). Applies to capacity-full and a capture that
//     landed on an already-cancelled/closed booking (customer never got a
//     ticket).
// The owed amount is persisted on payments.refund_amount_due at the first claim
// and never overwritten; retries always re-use it instead of re-deriving.
export type RefundPolicy = "customer" | "organizer"

export function refundPolicyForReason(reason: string | null | undefined): RefundPolicy {
  return reason === "registration_cancellation" ? "customer" : "organizer"
}

// The exact amount to refund, from the stored breakdown — never a recomputed
// percentage. organizer_share is set only when confirm_payment succeeded, so
// it is the definitive "did the customer get a ticket" signal.
export function refundAmountForPayment(payment: {
  amount: number | null | undefined
  platform_fee?: number | null
  organizer_share?: number | null
  customer_ticket_amount?: number | null
}): number {
  // Confirmed booking (organizer_share set) refunds the discounted ticket
  // amount the customer actually paid, never the organizer's credited share
  // (platform-funded coupons credit the organizer the full base price).
  if (payment.organizer_share != null) {
    if (payment.customer_ticket_amount != null) {
      return Math.max(Number(payment.customer_ticket_amount), 0)
    }
    return Math.max(Number(payment.amount ?? 0) - Number(payment.platform_fee ?? 0), 0)
  }
  return Math.max(Number(payment.amount ?? 0), 0)
}

export function customerOwedAmount(payment: {
  amount: number | null | undefined
  platform_fee?: number | null
  customer_ticket_amount?: number | null
}): number {
  if (payment.customer_ticket_amount != null) {
    return Math.max(Number(payment.customer_ticket_amount), 0)
  }
  const fee = Math.max(Number(payment.platform_fee ?? 0), 0)
  return Math.max(Number(payment.amount ?? 0) - fee, 0)
}

// How a failed/in-flight refund must be RETRIED: the persisted owed amount
// and the persisted cancellation type — never re-derived. A failed
// customer-cancellation refund retries exactly refund_amount_due (ticket
// only, fee kept); organizer-cancellation refunds retry the persisted owed
// amount (ticket only, fee kept for a confirmed booking; full amount for a
// never-confirmed capture).
// The old `refunded_amount ?? amount` fallback retried the FULL amount for
// failed self-cancels — handing back the fee the platform is entitled to
// keep. Legacy rows without persisted due/reason keep the historical
// fallback (documented residual for pre-migration failures only).
export function refundRetryPlan(row: {
  amount?: number | null
  refunded_amount?: number | null
  refund_amount_due?: number | null
  refund_reason?: string | null
}): { amount: number; reason: string } {
  return {
    amount: Number(row.refund_amount_due ?? row.refunded_amount ?? row.amount ?? 0),
    reason: row.refund_reason ?? "reconcile_refund_retry",
  }
}

// A refund that can never succeed for this row (no captured payment id, or the
// claim machine rejects its current state). Callers should stop retrying and
// flag it for manual follow-up instead of looping forever.
export class RefundNotPossibleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RefundNotPossibleError"
  }
}

// Settle a provider refund state into our ledger.
//   processed -> closes the customer debt AND debits the organizer share once
//   pending/queued/requested -> status sync only, debt stays reserved
// The database keeps the refund owed until 'processed'; a failed attempt never
// releases the organizer's money, it is retried instead.
export async function settleRefund(
  supabase: any,
  paymentId: string,
  refundId: string | null | undefined,
  status: string,
  amount?: number | null,
): Promise<any> {
  const { data, error } = await supabase.rpc("settle_payment_refund", {
    p_payment_id: paymentId,
    p_refund_id: refundId ?? null,
    p_status: status,
    p_amount: amount ?? null,
  })
  if (error) throw error
  if (data?.error) throw new Error(data.error)
  return data
}

// Record a failed attempt WITHOUT releasing the debt. The refund remains owed
// and is retried (the next claim_payment_refund may reclaim it).
export async function markRefundFailed(
  supabase: any,
  paymentId: string,
  refundId?: string | null,
  amount?: number | null,
): Promise<any> {
  const { data, error } = await supabase.rpc("complete_payment_refund", {
    p_payment_id: paymentId,
    p_success: false,
    p_refund_id: refundId ?? null,
    p_status: "failed",
    p_amount: amount ?? null,
  })
  if (error) throw error
  if (data?.error) throw new Error(data.error)
  return data
}

// Exactly-once refund issuance. All refund entry points (cancel-event,
// cancel-registration, issue-refund, reconcile retry) must go through this:
//   1. claim_payment_refund     -> atomic lock; exactly one winner per payment
//                                  (also persists refund_reason + the owed
//                                  refund_amount_due exactly once)
//   2. Retry pre-check          -> on a stale claim or any retry, ask Razorpay
//                                  whether a prior attempt already sent money
//   3. Razorpay refund          -> the single provider call
//   4. complete_payment_refund  -> persists 'issued'; the wallet is NOT debited
//                                  here. The organizer share is debited only
//                                  when the provider reaches 'processed'
//                                  (webhook / reconcile / immediate response).
// If the pre-check itself fails, the claim is released and the error is
// surfaced: never send money unless we proved none was sent. Provider failures
// after the POST are re-checked the same way before giving up.
export interface AttemptRefundOptions {
  // The caller already atomically claimed the refund (e.g. the customer-cancel
  // RPC) — skip a second claim, which would answer 'conflict' against itself.
  claimHeld?: boolean
  attempt?: number
}

export async function attemptRefund(
  supabase: any,
  payment: { id: string; razorpay_payment_id?: string | null },
  amount: number,
  walletReason: string,
  options: AttemptRefundOptions = {},
): Promise<RefundOutcome> {
  if (!payment.razorpay_payment_id) {
    throw new RefundNotPossibleError(`Payment ${payment.id} has no razorpay_payment_id`)
  }

  let claim: any
  if (options.claimHeld) {
    claim = {
      ok: true,
      attempt: Math.max(Number(options.attempt ?? 1), 1),
      stale_reclaimed: false,
    }
  } else {
    const { data, error: claimErr } = await supabase.rpc("claim_payment_refund", {
      p_payment_id: payment.id,
      p_reason: walletReason,
      p_amount: amount,
    })
    if (claimErr) throw claimErr
    claim = data
  }

  if (claim?.error) throw new RefundNotPossibleError(claim.error)
  if (claim?.already_refunded) {
    return {
      status: "already_refunded",
      refund_id: claim.razorpay_refund_id,
      refund_status: claim.refund_status ?? null,
    }
  }
  if (claim?.conflict) {
    // Another flow holds a fresh claim on this payment — back off, never
    // double-refund. The holder settles it (or a stale reclaim recovers it).
    return { status: "conflict" }
  }

  // A 100% coupon leaves nothing to send back. The provider cannot refund zero,
  // so the obligation (and the organizer/promo reversal) completes here. The
  // database refuses this unless the recorded debt really is zero.
  if (amount === 0) {
    await settleRefund(supabase, payment.id, null, "processed", 0)
    return { status: "issued", refund_id: null, refund_status: "processed", amount: 0, attempt: claim?.attempt }
  }

  // Several refunds make up the whole: each is recorded under its own id first.
  const recordParts = async (sent: SentSoFar) => {
    for (const r of sent.live ?? []) await recordProviderRefund(supabase, { ...r, payment_id: payment.razorpay_payment_id })
  }

  // The amount is what this one refund moved, not what was owed in total.
  const completeIssued = async (refund: any, issuedAmount: number) => {
    const { data, error } = await supabase.rpc("complete_payment_refund", {
      p_payment_id: payment.id,
      p_success: true,
      p_refund_id: refund.id,
      p_status: mapRefundStatus(refund.status),
      p_amount: Number(refund.amount ?? issuedAmount),
      p_wallet_reason: walletReason,
      // Never debit at issuance — the organizer is debited once the refund
      // reaches 'processed' (see settle_payment_refund).
      p_debit_wallet: false,
    })
    if (error) throw error
    // The RPC reports "no live claim"/"payment not found" in a JSONB {error}
    // body (not a transport error); surface it so we never treat an unsettled
    // claim as issued.
    if (data?.error) throw new Error(data.error)
    return refund
  }

  const releaseClaim = async () => {
    // Best-effort release: never mask the original provider error and never
    // chain a catch handler on the PostgREST thenable (it has no catch method).
    try {
      const { data, error } = await supabase.rpc("complete_payment_refund", {
        p_payment_id: payment.id,
        p_success: false,
      })
      if (error) {
        console.error(`[refund] failed to release claim for ${payment.id}:`, error)
        return
      }
      if (data?.error) {
        console.error(`[refund] failed to release claim for ${payment.id}:`, data.error)
      }
    } catch (releaseErr) {
      console.error(`[refund] failed to release claim for ${payment.id}:`, releaseErr)
    }
  }

  // The claim is held now, so no other flow here can issue a refund. Razorpay is
  // still asked first, every time: an earlier attempt may have reached it before
  // a crash, or someone may have refunded from the Razorpay Dashboard.
  let before: SentSoFar
  try {
    before = sentSoFar(await fetchProviderRefunds(payment.razorpay_payment_id))
  } catch (err) {
    // Fail closed: we cannot prove no refund was sent, so send nothing.
    await releaseClaim()
    throw err
  }

  // The customer already has everything they are owed: record it, send nothing.
  const adopt = async (sent: SentSoFar): Promise<RefundOutcome> => {
    const existing = sent.refund!
    if ((sent.live?.length ?? 0) > 1) await recordParts(sent)
    await completeIssued(existing, sent.total)
    await closeUnexpectedRefundAlert(supabase, existing.id)
    if (sent.total > amount) {
      await recordAlert(supabase, {
        severity: "critical",
        category: "payment",
        title: "Customer was refunded more than they were owed",
        dedupeKey: `excess:${payment.id}`,
        details: {
          payment_id: payment.id,
          razorpay_payment_id: payment.razorpay_payment_id,
          razorpay_refund_id: existing.id,
          owed: amount,
          refunded: sent.total,
          excess: sent.total - amount,
        },
      })
    }
    console.warn(`[refund] recovered existing refund ${existing.id} for payment ${payment.id} (attempt ${claim.attempt})`)
    return {
      status: "issued",
      refund_id: existing.id,
      refund_status: mapRefundStatus(existing.status),
      amount: sent.total,
      attempt: claim.attempt,
      recovered: true,
    }
  }
  if (before.refund && before.total >= amount) return await adopt(before)

  // Part of it was already sent outside this system: only the rest is owed.
  const remaining = amount - before.total
  if (before.refund) {
    try {
      await recordParts(before)
    } catch (err) {
      await releaseClaim()
      throw err
    }
  }

  let refund: any
  // The idempotency key MUST be unique per captured payment, not just per
  // payment row: re-quoting reuses the same row and resets refund_attempt_count
  // to 0 (see clearRefundFieldsForRequote), so ref_<row>_<attempt> collided
  // with the PREVIOUS sale's refund and Razorpay rejected it with
  // "Different request with the same idempotency key has already been
  // processed." Including razorpay_payment_id (unique per capture) keeps the
  // first and second sale's refund keys distinct.
  const receipt = `ref_${payment.id}_${payment.razorpay_payment_id}_${claim.attempt}`
  try {
    refund = await razorpayPost(
      `payments/${payment.razorpay_payment_id}/refund`,
      {
        amount: remaining,
        receipt,
      },
      { idempotencyKey: receipt },
    )
    await completeIssued(refund, remaining)
    if (before.refund) await closeUnexpectedRefundAlert(supabase, before.refund.id)
    return { status: "issued", refund_id: refund.id, refund_status: mapRefundStatus(refund.status), amount, attempt: claim.attempt }
  } catch (err) {
    // The refund may exist at Razorpay although the call failed. Ask first, and
    // accept it only when the customer has received the whole amount: adopting a
    // part as if it were everything would leave them short.
    const after = await sentSoFarOrNothing(payment.razorpay_payment_id)
    if (after.refund && after.total >= amount) return await adopt(after)

    if (err instanceof RazorpayUncertainOutcomeError) {
      // UNCERTAINTY PROTOCOL: a timeout or 5xx, and the refund is not visible
      // yet. Keep the claim: releasing it would let a second caller send another
      // refund while this one is in flight. Reconcile or the stale reclaim
      // handles it after the quiet period.
      console.warn(
        `[refund] Uncertain outcome for payment ${payment.id}: ${err.message}. Claim preserved for reconciliation.`,
      )
      throw err
    }
    // Release the claim as 'failed' so a later retry may claim again.
    await releaseClaim()
    throw err
  }
}

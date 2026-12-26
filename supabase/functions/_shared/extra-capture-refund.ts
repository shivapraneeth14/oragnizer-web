import { razorpayPost, RazorpayClientError } from "./razorpay.ts"
import { recordProviderRefund } from "./provider-refunds.ts"
import { fetchProviderRefunds, mapRefundStatus, sentSoFar, sentSoFarOrNothing } from "./refunds.ts"

/**
 * Refund a capture that can never fulfil or modify a booking (duplicate
 * capture / amount mismatch). Uses the unified payment_refund_history
 * obligation lifecycle and the same provider idempotency protocol as normal
 * refunds, but never touches booking status, wallet, sale or coupon state.
 */
export async function refundExtraCapture(
  supabase: any,
  input: {
    paymentId: string
    paymentOrderId?: string | null
    razorpayPaymentId: string
    amount: number
    reason: string
  },
): Promise<{ ok: boolean; pending?: boolean; refundId?: string | null; status?: string | null; error?: string }> {
  if (!input.paymentOrderId) {
    return { ok: false, error: "Local payment order is required for an extra-capture refund." }
  }
  if (!input.razorpayPaymentId || input.amount <= 0) {
    return { ok: false, error: "A captured payment id and positive amount are required." }
  }

  const { data: claim, error: claimErr } = await supabase.rpc("claim_capture_refund", {
    p_payment_order_id: input.paymentOrderId,
    p_reason: input.reason,
    p_amount: input.amount,
    p_razorpay_payment_id: input.razorpayPaymentId,
  })
  if (claimErr) throw claimErr
  if (claim?.error) return { ok: false, error: String(claim.error) }
  if (claim?.already_refunded) {
    return { ok: true, refundId: claim.razorpay_refund_id, status: claim.refund_status }
  }
  if (claim?.conflict) {
    return { ok: true, pending: true, status: "pending" }
  }

  const obligationId = String(claim.obligation_id)
  const captureId = String(claim.razorpay_payment_id ?? input.razorpayPaymentId)
  const refundAmount = Number(claim.refund_amount ?? input.amount)

  // Never send money the provider has already returned for this capture. A failed
  // lookup throws: the obligation stays owed and is retried.
  const sent = sentSoFar(await fetchProviderRefunds(captureId))
  const existing = sent.refund
  const remaining = refundAmount - sent.total
  if ((sent.live?.length ?? 0) > 1 || (existing && remaining > 0)) {
    for (const r of sent.live ?? []) await recordProviderRefund(supabase, { ...r, payment_id: captureId })
  }
  if (existing?.id && remaining <= 0) {
    const status = mapRefundStatus(existing.status)
    const { data, error } = await supabase.rpc("complete_capture_refund", {
      p_obligation_id: obligationId,
      p_success: status !== "failed",
      p_refund_id: existing.id,
      p_status: status,
      p_amount: Number(existing.amount ?? sent.total),
    })
    if (error) throw error
    if (data?.error) return { ok: false, error: String(data.error) }
    return { ok: true, refundId: existing.id, status }
  }

  let refund: any
  try {
    refund = await razorpayPost(
      `payments/${captureId}/refund`,
      { amount: remaining, notes: { reason: input.reason, payment_order_id: input.paymentOrderId } },
      { idempotencyKey: `extra_${obligationId.replaceAll("-", "")}${sent.total ? `_${remaining}` : ""}${claim.returned ? `_r${claim.returned}` : ""}` },
    )
  } catch (err) {
    if (err instanceof RazorpayClientError) {
      await supabase.rpc("complete_capture_refund", {
        p_obligation_id: obligationId,
        p_success: false,
        p_refund_id: null,
        p_status: "failed",
        p_amount: refundAmount,
      })
      return { ok: false, error: "The payment provider rejected the extra-capture refund. It remains owed and will be retried." }
    }

    // Timeout/5xx: never fail blindly. A provider lookup decides whether the
    // refund actually exists; otherwise the claim remains pending for reconcile.
    const after = await sentSoFarOrNothing(captureId)
    const recovered = after.refund
    if (recovered?.id && after.total >= refundAmount) {
      const status = mapRefundStatus(recovered.status)
      await supabase.rpc("complete_capture_refund", {
        p_obligation_id: obligationId,
        p_success: status !== "failed",
        p_refund_id: recovered.id,
        p_status: status,
        p_amount: Number(recovered.amount ?? after.total),
      })
      return { ok: true, refundId: recovered.id, status }
    }
    return { ok: true, pending: true, status: "pending" }
  }

  if (!refund?.id) {
    return { ok: false, error: "Razorpay did not return a refund id." }
  }
  const status = mapRefundStatus(refund.status)
  const { data, error } = await supabase.rpc("complete_capture_refund", {
    p_obligation_id: obligationId,
    p_success: true,
    p_refund_id: refund.id,
    p_status: status,
    p_amount: Number(refund.amount ?? remaining),
  })
  if (error) throw error
  if (data?.error) return { ok: false, error: String(data.error) }

  // Notification once per obligation (retries may revisit the same row).
  const { data: alreadyNotified } = await supabase
    .from("payment_audit_log")
    .select("id")
    .eq("action", "capture_refund_notified")
    .eq("payment_id", input.paymentId)
    .contains("details", { obligation_id: obligationId })
    .maybeSingle()
  if (!alreadyNotified) {
    const { data: reg } = await supabase
      .from("payments")
      .select("registration_id")
      .eq("id", input.paymentId)
      .maybeSingle()
    const { data: registration } = reg?.registration_id
      ? await supabase.from("registrations").select("user_id").eq("id", reg.registration_id).maybeSingle()
      : { data: null }
    if (registration?.user_id) {
      await supabase.from("notifications").insert({
        user_id: registration.user_id,
        type: "refund_initiated",
        title: "Refund started",
        body: input.reason === "duplicate_capture"
          ? "We received an extra payment for your booking. A full refund of the extra payment has been started automatically."
          : "We received a payment that did not match your booking amount. A full refund has been started automatically.",
        payload: { payment_id: input.paymentId, refund_id: refund.id, amount: refundAmount },
      })
    }
    await supabase.from("payment_audit_log").insert({
      action: "capture_refund_notified",
      payment_id: input.paymentId,
      details: { obligation_id: obligationId, refund_id: refund.id, amount: refundAmount },
    })
  }

  return { ok: true, refundId: refund.id, status }
}

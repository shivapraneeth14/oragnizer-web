import { recordAlert } from "./alerts.ts"
import { refundExtraCapture } from "./extra-capture-refund.ts"
import { attemptRefund, fetchProviderRefunds } from "./refunds.ts"
import { recordProviderRefund } from "./provider-refunds.ts"
import { razorpayGet } from "./razorpay.ts"

// The one path from "Razorpay says something about this order" to local state.
// Used by the webhook, verify-payment, create-payment, cleanup-booking and the
// reconcile worker, so none of them can treat the same capture differently.

export interface CheckoutOrder {
  id: string
  payment_id: string
  razorpay_order_id: string
}

export interface ProviderCapture {
  id: string
  status?: string | null
  amount?: number | null
  amount_refunded?: number | null
  currency?: string | null
}

export type CaptureOutcome =
  | { state: "confirmed" | "already_confirmed" }
  | { state: "refund"; reason: string }

export type OrderOutcome =
  | CaptureOutcome
  | { state: "inflight"; until: string | null }
  | { state: "unpaid" }
  | { state: "unreachable" }
  | { state: "manual"; reason: string }

export interface SettlementDeps {
  listOrderPayments(razorpayOrderId: string): Promise<ProviderCapture[]>
  refundExtra(input: {
    paymentId: string
    paymentOrderId: string
    razorpayPaymentId: string
    amount: number
    reason: string
  }): Promise<unknown>
  refundBooking(paymentId: string, amount: number, reason: string): Promise<unknown>
  alert(input: Parameters<typeof recordAlert>[1]): Promise<void>
  recordOutside?(order: CheckoutOrder, capture: ProviderCapture): Promise<void>
}

export type ProviderVerdict = "captured" | "inflight" | "unpaid"

// 'authorized' and 'created' attempts may still become captures. 'failed' and
// fully 'refunded' ones cannot.
export function classifyOrderPayments(payments: ProviderCapture[]): ProviderVerdict {
  if (payments.some((p) => p.status === "captured")) return "captured"
  if (payments.some((p) => p.status === "authorized" || p.status === "created")) return "inflight"
  return "unpaid"
}

export function defaultSettlementDeps(supabase: any): SettlementDeps {
  return {
    listOrderPayments: async (id) => (await razorpayGet(`orders/${id}/payments`))?.items ?? [],
    refundExtra: (input) => refundExtraCapture(supabase, input),
    refundBooking: async (paymentId, amount, reason) => {
      const { data: payment, error } = await supabase
        .from("payments").select("id, razorpay_payment_id").eq("id", paymentId).single()
      if (error) throw error
      const outcome = await attemptRefund(supabase, payment, amount, reason)
      if (outcome.status === "issued") await announceRefund(supabase, paymentId, amount, reason, outcome.refund_id)
      return outcome
    },
    alert: (input) => recordAlert(supabase, input),
    // The money still moved, in and out: it is recorded even though nothing is decided.
    recordOutside: async (order, capture) => {
      const { error } = await supabase.rpc("record_unbooked_capture", {
        p_capture: capture.id, p_amount: Number(capture.amount ?? 0), p_payment_id: order.payment_id, p_event_id: null,
      })
      if (error) throw error
      for (const r of await fetchProviderRefunds(capture.id)) await recordProviderRefund(supabase, { ...r, payment_id: capture.id })
    },
  }
}

async function announceRefund(supabase: any, paymentId: string, amount: number, reason: string, refundId?: string | null) {
  const { data: pay } = await supabase
    .from("payments")
    .select("platform_fee, registrations!inner(user_id, event_id, events!inner(title))")
    .eq("id", paymentId).maybeSingle()
  const fee = Number(pay?.platform_fee ?? 0)
  if (fee > 0) {
    await supabase.from("payment_audit_log").insert({
      action: "commission_reversed",
      payment_id: paymentId,
      details: { commission_amount: fee, reason, note: "Booking was never confirmed: full amount refunded, including the platform fee" },
    })
  }
  const reg = Array.isArray(pay?.registrations) ? pay.registrations[0] : pay?.registrations
  if (reg?.user_id) {
    await supabase.from("notifications").insert({
      user_id: reg.user_id,
      type: "refund_initiated",
      title: "Refund Initiated",
      body: `We received your payment, but the booking for "${reg.events?.title ?? "your event"}" could not be completed. A full refund of ₹${(amount / 100).toFixed(2)} is being processed.`,
      payload: { payment_id: paymentId, event_id: reg.event_id ?? null, amount, refund_id: refundId ?? null },
    })
  }
}

/** Turn one provider capture into a booking, or into a full refund. Safe to repeat. */
export async function settleCapture(
  supabase: any,
  order: CheckoutOrder,
  capture: ProviderCapture,
  deps: SettlementDeps = defaultSettlementDeps(supabase),
): Promise<CaptureOutcome> {
  const amount = Number(capture.amount ?? 0)
  const extra = (reason: string) =>
    deps.refundExtra({
      paymentId: order.payment_id,
      paymentOrderId: order.id,
      razorpayPaymentId: capture.id,
      amount,
      reason,
    })

  const { data, error } = await supabase.rpc("confirm_payment_order", {
    p_payment_id: order.payment_id,
    p_razorpay_order_id: order.razorpay_order_id,
    p_expected_amount: amount,
    p_expected_currency: capture.currency || "INR",
    p_razorpay_payment_id: capture.id,
  })
  if (error) throw error

  if (data?.action === "confirmed") return { state: "confirmed" }
  if (data?.action === "skipped") {
    return data.reason === "already_refunded"
      ? { state: "refund", reason: "already_refunded" }
      : { state: "already_confirmed" }
  }

  if (data?.action === "refund_required") {
    const reason = String(data.reason || "payment_not_fulfillable")
    try {
      if (reason === "duplicate_capture") await extra(reason)
      else await deps.refundBooking(order.payment_id, amount, reason)
    } catch (err) {
      // The debt is already recorded, and the refund worker retries it.
      console.error(`refund for capture ${capture.id} not started yet:`, err)
      if (reason === "duplicate_capture") throw err
    }
    return { state: "refund", reason }
  }

  if (data?.code === "amount_mismatch" || data?.code === "currency_mismatch") {
    await deps.alert({
      severity: "critical",
      category: "payment",
      title: "Captured amount or currency does not match the checkout",
      dedupeKey: `capture_mismatch:${capture.id}`,
      details: {
        payment_id: order.payment_id,
        payment_order_id: order.id,
        razorpay_payment_id: capture.id,
        captured_amount: amount,
        captured_currency: capture.currency ?? null,
        note: "The amount actually captured is being refunded in full.",
      },
    })
    const { error: failErr } = await supabase.rpc("fail_payment_order", { p_order_id: order.id, p_reason: "capture_amount_mismatch" })
    if (failErr) throw failErr
    await extra("capture_amount_mismatch")
    return { state: "refund", reason: "capture_amount_mismatch" }
  }

  throw new Error(`confirm_payment_order: ${data?.error ?? "unexpected response"}`)
}

/** Ask Razorpay about one order and apply the answer. Never guesses. */
export async function checkCheckoutOrder(
  supabase: any,
  order: CheckoutOrder,
  deps: SettlementDeps = defaultSettlementDeps(supabase),
): Promise<OrderOutcome> {
  const record = async (state: "unpaid" | "inflight" | "unreachable") => {
    const { data, error } = await supabase.rpc("record_checkout_provider_state", { p_order_id: order.id, p_state: state })
    if (error) throw error
    if (data?.ok === false) throw new Error(`record_checkout_provider_state: ${data.error}`)
    return data
  }

  let payments: ProviderCapture[]
  try {
    payments = await deps.listOrderPayments(order.razorpay_order_id)
  } catch (err) {
    console.error(`Razorpay lookup failed for order ${order.razorpay_order_id}:`, err)
    await record("unreachable")
    return { state: "unreachable" }
  }

  const verdict = classifyOrderPayments(payments)
  if (verdict === "unpaid") {
    await record("unpaid")
    return { state: "unpaid" }
  }
  if (verdict === "inflight") {
    const result = await record("inflight")
    return { state: "inflight", until: result?.until ?? null }
  }

  const captures = payments.filter((p) => p.status === "captured")
  if (captures.some((c) => Number(c.amount_refunded ?? 0) > 0)) {
    for (const c of captures) await deps.recordOutside?.(order, c)
    // Someone already moved part of this money back at Razorpay. Issuing a
    // ticket or another refund on top would be a guess.
    await record("unreachable")
    await deps.alert({
      severity: "critical",
      category: "payment",
      title: "Capture was partly refunded outside the platform",
      dedupeKey: `partial_provider_refund:${order.id}`,
      details: { payment_id: order.payment_id, payment_order_id: order.id, captures: captures.map((c) => c.id) },
    })
    return { state: "manual", reason: "partly_refunded_at_provider" }
  }

  let result: OrderOutcome = { state: "unpaid" }
  for (const capture of captures) {
    const one = await settleCapture(supabase, order, capture, deps)
    // A booking outranks the refund of an extra capture on the same order.
    if (result.state !== "confirmed" && result.state !== "already_confirmed") result = one
  }
  return result
}

/** Orders of one payment that Razorpay could still collect money on. */
export async function openProviderOrders(supabase: any, paymentId: string): Promise<CheckoutOrder[]> {
  const { data, error } = await supabase
    .from("payment_orders")
    .select("id, payment_id, razorpay_order_id")
    .eq("payment_id", paymentId)
    .not("razorpay_order_id", "is", null)
    .not("provider_status", "in", "(captured,paid)")
    .gte("created_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    .order("created_at", { ascending: false })
    .limit(10)
  if (error) throw error
  return data ?? []
}

/** Check every open order of a payment; returns the outcome that matters most. */
export async function checkOpenOrders(
  supabase: any,
  paymentId: string,
  deps?: SettlementDeps,
): Promise<OrderOutcome | null> {
  const rank = ["confirmed", "already_confirmed", "refund", "manual", "inflight", "unreachable", "unpaid"]
  let best: OrderOutcome | null = null
  for (const order of await openProviderOrders(supabase, paymentId)) {
    const outcome = await checkCheckoutOrder(supabase, order, deps ?? defaultSettlementDeps(supabase))
    if (!best || rank.indexOf(outcome.state) < rank.indexOf(best.state)) best = outcome
  }
  return best
}

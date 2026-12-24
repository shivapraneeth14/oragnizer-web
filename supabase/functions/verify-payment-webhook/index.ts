import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { createHmac } from "node:crypto"
import { safeEqual } from "../_shared/crypto.ts"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { attemptRefund, settleRefund, markRefundFailed } from "../_shared/refunds.ts"
import { refundSyncRowTrustworthy } from "../_shared/payments.ts"
import { logError } from "../_shared/logger.ts"
import { settleCapture } from "../_shared/checkout-settlement.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { rupees } from "../_shared/fees.ts"
import { recordAlert } from "../_shared/alerts.ts"
import { recordAndReport } from "../_shared/unexpected-refunds.ts"
import { recordProviderRefund } from "../_shared/provider-refunds.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const RAZORPAY_WEBHOOK_SECRET = requiredEnv("RAZORPAY_WEBHOOK_SECRET")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

function verifySignature(payload: string, signature: string, secret: string): boolean {
  const hmac = createHmac("sha256", secret)
  hmac.update(payload)
  const expected = hmac.digest("hex")
  return safeEqual(expected, signature)
}

// Razorpay refund entity status -> our payments.refund_status domain.
const REFUND_STATUS_MAP: Record<string, string> = {
  created: "queued",
  pending: "pending",
  queued: "queued",
  initiated: "pending",
  processed: "processed",
  failed: "failed",
  cancelled: "failed",
}

async function processRefund(paymentId: string, amount: number, reason: string = "capacity_full") {
  const { data: payment } = await supabase.from("payments").select("id, amount, registration_id, platform_fee, organizer_share, razorpay_payment_id").eq("id", paymentId).single()
  if (!payment?.razorpay_payment_id) return

  const { data: registration } = await supabase.from("registrations").select("event_id, user_id").eq("id", payment.registration_id).single()

  let eventTitle: string | null = null
  if (registration) {
    const { data: event } = await supabase.from("events").select("title").eq("id", registration.event_id).single()
    if (event) eventTitle = event.title
  }

  // Claim-guarded: concurrent deliveries (or a retry racing reconcile) cannot
  // issue two provider refunds — exactly one wins, the loser backs off.
  const outcome = await attemptRefund(supabase, payment, amount, reason)

  if (outcome.status === "issued") {
    // Full refund to the customer — the claim RPC already clawed the
    // organizer's share through debit_wallet exactly once inside its lock.
    // Zero the platform commission for this transaction in the audit trail.
    const platformFee = Math.max(Number(payment.platform_fee ?? 0), 0)
    if (platformFee > 0) {
      await supabase.from("payment_audit_log").insert({
        action: "commission_reversed",
        payment_id: paymentId,
        details: {
          commission_amount: platformFee,
          reason,
          note: `Platform commission zeroed — customer refunded the full ${rupees(Number(payment.amount))} including our fee`,
        },
      })
    }

    // Tell the customer their refund is on the way.
    if (registration?.user_id) {
      await supabase.from("notifications").insert({
        user_id: registration.user_id,
        type: "refund_initiated",
        title: "Refund Initiated",
        body: `Refund of ${rupees(Number(amount))} for "${eventTitle ?? "your booking"}" is being processed.`,
        payload: { payment_id: paymentId, event_id: registration.event_id ?? null, amount, refund_id: outcome.refund_id ?? null },
      })
    }
    return
  }

  // Another flow already refunded this payment (or holds the claim). Nothing
  // to issue; the winner's audit trail tells the story.
  await supabase.from("payment_audit_log").insert({
    action: "refund_already_processed",
    payment_id: paymentId,
    details: { outcome: outcome.status, reason },
  })
}

// Keep payments.refund_status in sync with Razorpay refund webhooks so the
// reconcile retry job can see the real state (pending/failed/queued instead
// of a guessed "requested").
async function reportRefundSyncError(e: unknown, paymentId: string, entity: any): Promise<void> {
  // A database or network failure (it carries a code) may pass: let the request
  // fail so Razorpay delivers again. A refusal by our own rules will not change
  // on its own, so an admin has to look at it.
  if (!(e instanceof Error) || "code" in e) throw e
  logError("refund-webhook refused", e)
  await recordAlert(supabase, {
    severity: "critical",
    category: "payment",
    dedupeKey: entity.id,
    title: "A refund update from Razorpay could not be recorded",
    details: { payment_id: paymentId, razorpay_refund_id: entity.id, status: entity.status, reason: e.message },
  })
}

async function syncRefundState(entity: any, _eventType: string): Promise<void> {
  if (!entity?.id) return

  const mappedStatus = REFUND_STATUS_MAP[entity.status]
  if (!mappedStatus) return

  // A refund we hold as completed now reads as failed: it either really came back
  // (verified at Razorpay, then owed again) or this notice is old. Nothing else applies.
  if (mappedStatus === "failed") {
    const known = await recordProviderRefund(supabase, entity)
    if (known?.returned || known?.needs_verification || known?.state === "returned") return
  }

  // Capture-only refund obligations (duplicate / mismatch captures) never
  // touch the booking payment row or wallet. Sync them through their own RPC.
  const { data: extraObligation } = await supabase
    .from("payment_refund_history")
    .select("id, payment_id, refund_reason")
    .eq("razorpay_refund_id", entity.id)
    .eq("source", "extra_capture")
    .maybeSingle()
  if (extraObligation) {
    const { data: syncResult, error: syncErr } = await supabase.rpc("complete_capture_refund", {
      p_obligation_id: extraObligation.id,
      p_success: mappedStatus !== "failed",
      p_refund_id: entity.id,
      p_status: mappedStatus,
      p_amount: Number(entity.amount ?? 0),
    })
    if (syncErr) throw syncErr
    if (syncResult?.error) throw new Error(syncResult.error)
    return
  }

  const paymentColumns = "id, refund_attempt_count, refund_claim_state, refund_status, status, razorpay_refund_id"

  let { data: paymentRow } = await supabase
    .from("payments")
    .select(paymentColumns)
    .eq("razorpay_refund_id", entity.id)
    .maybeSingle()

  let matchedByRefundId = Boolean(paymentRow?.id)

  if (!paymentRow?.id && entity.payment_id) {
    const { data: byPayment } = await supabase
      .from("payments")
      .select(paymentColumns)
      .eq("razorpay_payment_id", entity.payment_id)
      .maybeSingle()
    // Matching by capture id alone is ambiguous (ghost-refund bug): only
    // trust the fallback when the row is actually inside the refund claim
    // machine — see refundSyncRowTrustworthy.
    if (byPayment && refundSyncRowTrustworthy(byPayment)) {
      paymentRow = byPayment
    }
  }

  // Fallback if payment.refunded arrives before payment.captured (razorpay_payment_id is null)
  if (!paymentRow?.id && entity.order_id) {
    const { data: byOrder } = await supabase
      .from("payments")
      .select(paymentColumns)
      .eq("razorpay_order_id", entity.order_id)
      .maybeSingle()
    if (byOrder) {
      paymentRow = byOrder
    }
  }

  if (!paymentRow?.id) {
    await recordAndReport(supabase, entity)
    return
  }

  // A late event for an OLD (failed) refund id must never overwrite the state
  // of the current retry. Only accept the fallback match when the row has no
  // refund id yet or it is this same refund.
  if (!matchedByRefundId
      && paymentRow.razorpay_refund_id
      && paymentRow.razorpay_refund_id !== entity.id) {
    console.warn(`[refund-webhook] ignoring stale refund ${entity.id} for payment ${paymentRow.id} (current ${paymentRow.razorpay_refund_id})`)
    await recordAndReport(supabase, entity)
    return
  }

  const refundStatus = REFUND_STATUS_MAP[entity.status]
  if (!refundStatus) return

  if (refundStatus === "failed") {
    // Keep the debt: this attempt did not reach the customer. The attempt was
    // already counted by claim_payment_refund when it was issued, so the
    // webhook must not increment again (that halved the real retry budget).
    try {
      await markRefundFailed(supabase, paymentRow.id, entity.id, entity.amount)
    } catch (e) {
      await reportRefundSyncError(e, paymentRow.id, entity)
    }
  } else {
    // processed -> debit the organizer once and close the debt.
    // pending/queued -> status sync only; the debt stays reserved.
    try {
      await settleRefund(supabase, paymentRow.id, entity.id, refundStatus, entity.amount)
    } catch (e) {
      await reportRefundSyncError(e, paymentRow.id, entity)
    }
  }

  const { data: existingSyncAudit } = await supabase
    .from("payment_audit_log")
    .select("id")
    .eq("action", "refund_status_synced")
    .eq("payment_id", paymentRow.id)
    .contains("details", { razorpay_refund_id: entity.id, refund_status: refundStatus })
    .limit(1)
    .maybeSingle()
  if (!existingSyncAudit) {
    await supabase.from("payment_audit_log").insert({
      action: "refund_status_synced",
      payment_id: paymentRow.id,
      details: { razorpay_refund_id: entity.id, razorpay_status: entity.status, refund_status: refundStatus },
    })
  }

  // Money is back at the bank — tell the customer (with a rebook nudge when
  // the refund came from a cancellation: the gate will now let them rebook).
  if (refundStatus === "processed") {
    const { data: regRow } = await supabase
      .from("payments")
      .select("registration_id, refund_reason")
      .eq("id", paymentRow.id)
      .maybeSingle()
    const { data: reg } = regRow?.registration_id
      ? await supabase.from("registrations").select("user_id, event_id").eq("id", regRow.registration_id).maybeSingle()
      : { data: null }
    let eventTitle: string | null = null
    if (reg?.event_id) {
      const { data: ev } = await supabase.from("events").select("title").eq("id", reg.event_id).maybeSingle()
      eventTitle = ev?.title ?? null
    }
    if (reg?.user_id) {
      // Razorpay delivers BOTH refund.created (which for instant refunds already
      // carries status "processed") and refund.processed for the same refund.
      // Both map to "processed" here, so without this check the customer gets the
      // "Refund Completed" notification (and the payment timeline entry) twice.
      const { data: alreadyNotified } = await supabase
        .from("notifications")
        .select("id")
        .eq("user_id", reg.user_id)
        .eq("type", "refund_completed")
        .contains("payload", { refund_id: entity.id })
        .maybeSingle()

      if (!alreadyNotified) {
        const amountText = rupees(Number(entity.amount ?? 0))
        const titleText = eventTitle ? `"${eventTitle}"` : "your booking"
        // A cancelled event cannot be booked again, so only a customer's own
        // cancellation invites them back.
        const cancelledRefund = regRow?.refund_reason === "registration_cancellation"
        await supabase.from("notifications").insert({
          user_id: reg.user_id,
          type: "refund_completed",
          title: "Refund Completed",
          body: cancelledRefund
            ? `Refund of ${amountText} for ${titleText} is complete — you can rebook your spot now.`
            : `Refund of ${amountText} for ${titleText} has been sent back to your original payment method.`,
          payload: { payment_id: paymentRow.id, event_id: reg.event_id ?? null, amount: entity.amount ?? null, refund_id: entity.id, rebookable: cancelledRefund },
        })
      }
    }
  }
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, {
    methods: "POST, OPTIONS",
    headers: "Content-Type, Authorization, apikey, x-client-info",
  })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: corsHeaders })

  try {
    // Generous per-IP cap: pure abuse protection for the unauthenticated
    // endpoint, set high enough that real Razorpay bursts are never dropped.
    const ip = getClientIp(req)
    const rl = await checkRateLimit(ip, "verify-payment-webhook")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.text()

    const signature = req.headers.get("x-razorpay-signature")
    if (!signature) return new Response("Missing signature", { status: 401 })

    // Verify HMAC
    if (!await verifySignature(body, signature, RAZORPAY_WEBHOOK_SECRET)) {
      return new Response("Invalid signature", { status: 401 })
    }

    let payload: any
    try {
      payload = JSON.parse(body)
    } catch {
      return new Response("Malformed JSON", { status: 400, headers: corsHeaders })
    }
    if (!payload || typeof payload !== "object") {
      return new Response("Malformed JSON", { status: 400, headers: corsHeaders })
    }

    const eventType: string = payload.event
    const isCaptured = eventType === "payment.captured"
    const isRefundSync = eventType === "payment.refunded"
      || eventType === "refund.created"
      || eventType === "refund.pending"
      || eventType === "refund.queued"
      || eventType === "refund.initiated"
      || eventType === "refund.processed"
      || eventType === "refund.failed"
      || eventType === "refund.cancelled"

    if (!isCaptured && !isRefundSync) {
      return new Response("Unhandled event", { status: 200 })
    }

    // Webhook deduplication and dispatch
    const eventEntity = isCaptured
      ? payload.payload?.payment?.entity
      : (payload.payload?.refund?.entity ?? payload.payload?.payment?.entity)
    const razorpayHeaderId = req.headers.get("x-razorpay-event-id")
    if (!razorpayHeaderId && !eventEntity?.id) {
      return new Response("Missing event identifier", { status: 400 })
    }
    const razorpayEventId = razorpayHeaderId || `${eventEntity.id}_${eventType}`.replaceAll("_", "")

    if (isRefundSync) {
      const { data: seen, error: seenErr } = await supabase
        .from("processed_webhooks").select("id").eq("id", razorpayEventId).maybeSingle()
      if (seenErr) throw seenErr
      if (seen) return new Response("Already processed", { status: 200 })
      // Every step is safe to repeat, so the delivery is recorded only after it
      // has succeeded: a crash answers 500 and Razorpay's retry finishes the work.
      await syncRefundState(eventEntity, eventType)
      // Whatever the booking made of it, the movement itself is in the journal once.
      await recordProviderRefund(supabase, eventEntity)
      const { error: recordErr } = await supabase.rpc("try_process_webhook", {
        p_webhook_id: razorpayEventId,
        p_provider: "razorpay",
        p_event_type: eventType,
      })
      if (recordErr) logError("verify-payment-webhook dedup record", recordErr)
      return new Response("OK", { status: 200 })
    }

    const payment = eventEntity
    if (!payment?.order_id) return new Response("Missing order_id", { status: 400 })

    // Provider state validation: assert payment is actually captured and not already refunded
    if (payment.status !== "captured" || (payment.amount_refunded && payment.amount_refunded > 0)) {
      await syncRefundState(payment, eventType)
      return new Response("Payment not in captured state or already refunded", { status: 200 })
    }

    // Prefer the immutable checkout-order record. This also finds captures on
    // superseded/locally-expired orders, which must be revalidated or refunded.
    const { data: orderRow } = await supabase
      .from("payment_orders")
      .select("id, payment_id, amount, currency, local_status, expires_at, coupon_id")
      .eq("razorpay_order_id", payment.order_id)
      .maybeSingle()

    let paymentRow: any = null
    if (orderRow?.payment_id) {
      const { data } = await supabase
        .from("payments")
        .select("id, status, amount, currency, razorpay_payment_id, razorpay_order_id")
        .eq("id", orderRow.payment_id)
        .maybeSingle()
      paymentRow = data
    } else {
      const { data } = await supabase
        .from("payments")
        .select("id, status, amount, currency, razorpay_payment_id, razorpay_order_id")
        .eq("razorpay_order_id", payment.order_id)
        .maybeSingle()
      paymentRow = data
    }

    if (!paymentRow) {
      return new Response("Order not found", { status: 404 })
    }

    if (!orderRow) {
      // Legacy order not present in payment_orders history.
      const { data: confirmResult, error: confirmErr } = await supabase
        .rpc("confirm_payment_from_webhook", {
          p_payment_id: paymentRow.id,
          p_webhook_id: razorpayEventId,
          p_razorpay_payment_id: payment.id,
          p_expected_amount: payment.amount,
          p_expected_currency: payment.currency || "INR",
        })
      if (confirmErr) throw confirmErr
      if (confirmResult?.action === "refund_required") {
        await processRefund(paymentRow.id, payment.amount, confirmResult?.reason || "payment_not_fulfillable")
      }
      return new Response("OK", { status: 200 })
    }

    // Confirms the booking, or refunds this capture in full. It is safe to
    // repeat, so the delivery is recorded only after it has succeeded: a crash
    // or lock timeout answers 500 and Razorpay's retry does the work again.
    const outcome = await settleCapture(supabase, {
      id: orderRow.id,
      payment_id: paymentRow.id,
      razorpay_order_id: payment.order_id,
    }, payment)

    const { error: dedupErr } = await supabase.rpc("try_process_webhook", {
      p_webhook_id: razorpayEventId,
      p_provider: "razorpay",
      p_event_type: eventType,
    })
    if (dedupErr) logError("verify-payment-webhook dedup record", dedupErr)
    if (outcome.state === "already_confirmed") return new Response("Already processed", { status: 200 })
    if (outcome.state === "refund") return new Response("Refund issued", { status: 200 })

    return new Response("OK", { status: 200 })
  } catch (err) {
    logError("verify-payment-webhook", err)
    return new Response("Internal error", { status: 500 })
  }
})

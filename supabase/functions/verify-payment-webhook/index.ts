import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { createHmac } from "node:crypto"
import { safeEqual } from "../_shared/crypto.ts"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { attemptRefund, settleRefund, markRefundFailed } from "../_shared/refunds.ts"
import { refundSyncRowTrustworthy } from "../_shared/payments.ts"
import { logError } from "../_shared/logger.ts"
import { refundExtraCapture } from "../_shared/extra-capture-refund.ts"
import { getCorsHeaders } from "../_shared/cors.ts"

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
          note: `Platform commission zeroed — customer refunded the full ₹${(Number(payment.amount) / 100).toFixed(0)} including our fee`,
        },
      })
    }

    // Tell the customer their refund is on the way.
    if (registration?.user_id) {
      await supabase.from("notifications").insert({
        user_id: registration.user_id,
        type: "refund_initiated",
        title: "Refund Initiated",
        body: `Refund of ₹${(Number(amount) / 100).toFixed(0)} for "${eventTitle ?? "your booking"}" is being processed.`,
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
async function syncRefundState(entity: any, _eventType: string): Promise<void> {
  if (!entity?.id) return

  const mappedStatus = REFUND_STATUS_MAP[entity.status]
  if (!mappedStatus) return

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

  if (!paymentRow?.id) return

  // A late event for an OLD (failed) refund id must never overwrite the state
  // of the current retry. Only accept the fallback match when the row has no
  // refund id yet or it is this same refund.
  if (!matchedByRefundId
      && paymentRow.razorpay_refund_id
      && paymentRow.razorpay_refund_id !== entity.id) {
    console.warn(`[refund-webhook] ignoring stale refund ${entity.id} for payment ${paymentRow.id} (current ${paymentRow.razorpay_refund_id})`)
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
      console.error("[refund-webhook] failed to record refund failure:", e)
    }
  } else {
    // processed -> debit the organizer once and close the debt.
    // pending/queued -> status sync only; the debt stays reserved.
    try {
      await settleRefund(supabase, paymentRow.id, entity.id, refundStatus, entity.amount)
    } catch (e) {
      console.error("[refund-webhook] settle_payment_refund failed:", e)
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
        const amountText = `₹${(Number(entity.amount ?? 0) / 100).toFixed(0)}`
        const titleText = eventTitle ? `"${eventTitle}"` : "your booking"
        const cancelledRefund = regRow?.refund_reason === "registration_cancellation" ||
          regRow?.refund_reason === "event_cancellation"
        await supabase.from("notifications").insert({
          user_id: reg.user_id,
          type: "refund_completed",
          title: "Refund Completed",
          body: cancelledRefund
            ? `Refund of ${amountText} for ${titleText} is complete — you can rebook your spot now.`
            : `Refund of ${amountText} has been credited back to your account.`,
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
      const { data: dedupResult } = await supabase
        .rpc("try_process_webhook", {
          p_webhook_id: razorpayEventId,
          p_provider: "razorpay",
          p_event_type: eventType,
        })
      if (dedupResult === false) {
        return new Response("Already processed", { status: 200 })
      }
      await syncRefundState(eventEntity, eventType)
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

    // Extra capture after another capture already fulfilled the booking:
    // full refund of this actual captured amount, valid booking untouched.
    if (paymentRow.status === "success" || paymentRow.status === "refunded") {
      if (paymentRow.razorpay_payment_id === payment.id) {
        return new Response("Already processed", { status: 200 })
      }
      if (orderRow?.id) {
        await supabase.from("payment_orders").update({
          razorpay_payment_id: payment.id,
          captured_amount: Number(payment.amount ?? 0),
          captured_currency: payment.currency || "INR",
          provider_status: "captured",
          local_status: "duplicate_capture",
          updated_at: new Date().toISOString(),
        }).eq("id", orderRow.id)
      }
      await refundExtraCapture(supabase, {
        paymentId: paymentRow.id,
        paymentOrderId: orderRow?.id ?? null,
        razorpayPaymentId: payment.id,
        amount: Number(payment.amount ?? 0),
        reason: "duplicate_capture",
      })
      return new Response("Duplicate capture refund processed", { status: 200 })
    }

    const expectedAmount = Number(orderRow?.amount ?? paymentRow.amount)
    const expectedCurrency = String(orderRow?.currency ?? paymentRow.currency ?? "INR")
    if (Number(payment.amount) !== expectedAmount || (payment.currency && payment.currency !== expectedCurrency)) {
      await supabase.from("admin_alerts").insert({
        severity: "critical",
        alert_key: `webhook_amount_mismatch_${paymentRow.id}_${payment.id}`,
        message: `Captured amount/currency mismatch for order ${payment.order_id}: expected ₹${expectedAmount/100} ${expectedCurrency}, got ₹${Number(payment.amount ?? 0)/100} ${payment.currency || "unknown"}. The actual captured amount will be refunded.`
      })
      if (orderRow?.id) {
        await supabase.from("payment_orders").update({
          razorpay_payment_id: payment.id,
          captured_amount: Number(payment.amount ?? 0),
          captured_currency: payment.currency || "INR",
          provider_status: "captured",
          updated_at: new Date().toISOString(),
        }).eq("id", orderRow.id)
        await supabase.rpc("fail_payment_order", { p_order_id: orderRow.id, p_reason: "capture_amount_mismatch" })
      }
      await refundExtraCapture(supabase, {
        paymentId: paymentRow.id,
        paymentOrderId: orderRow?.id ?? null,
        razorpayPaymentId: payment.id,
        amount: Number(payment.amount ?? 0),
        reason: "capture_amount_mismatch",
      })
      return new Response("Capture mismatch refund processed", { status: 200 })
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

    // Atomic webhook dedup in the same DB as the confirmation transition.
    const { data: dedupResult, error: dedupErr } = await supabase.rpc("try_process_webhook", {
      p_webhook_id: razorpayEventId,
      p_provider: "razorpay",
      p_event_type: eventType,
    })
    if (dedupErr) throw dedupErr
    if (dedupResult === false) return new Response("Already processed", { status: 200 })

    const { data: confirmResult, error: confirmErr } = await supabase
      .rpc("confirm_payment_order", {
        p_payment_id: paymentRow.id,
        p_razorpay_order_id: payment.order_id,
        p_expected_amount: payment.amount,
        p_expected_currency: payment.currency || "INR",
        p_razorpay_payment_id: payment.id,
      })
    if (confirmErr) throw confirmErr

    if (confirmResult?.action === "skipped") return new Response("Already processed", { status: 200 })

    if (confirmResult?.action === "refund_required") {
      const reason = confirmResult?.reason || "capacity_full"
      if (reason === "duplicate_capture") {
        await refundExtraCapture(supabase, {
          paymentId: paymentRow.id,
          paymentOrderId: orderRow.id,
          razorpayPaymentId: payment.id,
          amount: Number(payment.amount ?? 0),
          reason,
        })
      } else {
        try {
          await processRefund(paymentRow.id, payment.amount, reason)
        } catch (refundErr) {
          logError("verify-payment-webhook refund", refundErr)
        }
      }
      return new Response("Refund issued", { status: 200 })
    }

    if (confirmResult?.error) {
      throw new Error(confirmResult.error)
    }

    return new Response("OK", { status: 200 })
  } catch (err) {
    // NOTE: Do NOT delete the processed_webhooks dedup row here. A failed
    // webhook must keep its claim so Razorpay's automatic retry is recognised
    // as already-processed and cannot cause duplicate financial side effects.
    // confirm_payment is idempotent (FOR UPDATE + status guard) and refunds are
    // claim-guarded, so a retry of an already-completed step is a safe no-op.
    logError("verify-payment-webhook", err)
    return new Response("Internal error", { status: 500 })
  }
})

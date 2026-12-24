import { getCorsHeaders } from "../_shared/cors.ts"
import { rupees } from "../_shared/fees.ts"
import { sweepUnexpectedRefunds } from "../_shared/unexpected-refunds.ts"
import { comparePayments } from "../_shared/provider-comparison.ts"
import { resendReturnedRefunds } from "../_shared/provider-refunds.ts"
import { importSettlements } from "../_shared/settlements.ts"
import { optionalEnv, requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { recordAlert } from "../_shared/alerts.ts"
import { recordWorkerRun, workerAuthorized } from "../_shared/http.ts"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { attemptRefund, markRefundFailed, refundRetryPlan, RefundNotPossibleError, settleRefund } from "../_shared/refunds.ts"
import {
  flagRefundExhausted,
  isProviderRefundDead,
  REFUND_ATTEMPT_CAP,
  refundPendingTooLong,
  shouldFlagExhausted,
} from "../_shared/refund-retry.ts"
import {
  PENDING_GIVE_UP_AFTER_MS,
  resolvePendingPayment,
  type PendingDeps,
} from "../_shared/reconcile-pending.ts"
import { razorpayGet } from "../_shared/razorpay.ts"
import { sendChigzoEmail } from "../_shared/send-email.ts"
import { refundExtraCapture } from "../_shared/extra-capture-refund.ts"
import { checkCheckoutOrder } from "../_shared/checkout-settlement.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)
const RECONCILE_SECRET = optionalEnv("RECONCILE_SECRET")


// Everything the pending-payment resolver needs from the real world. Kept as
// an explicit dependency object so the decision/ordering can be unit-tested
// without booting Deno.serve or reaching a live database.
const pendingDeps: PendingDeps = {
  getOrder: async (orderId) => await razorpayGet(`orders/${orderId}`),
  listOrderPayments: async (orderId) => {
    const body = await razorpayGet(`orders/${orderId}/payments`)
    return body?.items ?? []
  },
  setCapturedPaymentId: async (paymentId, capturedPaymentId) => {
    const { error } = await supabase
      .from("payments")
      .update({ razorpay_payment_id: capturedPaymentId })
      .eq("id", paymentId)
    if (error) throw error
  },
  confirmPayment: async (paymentId, captured, orderId) => {
    const { data, error } = await supabase.rpc("confirm_payment_order", {
      p_payment_id: paymentId,
      p_razorpay_order_id: orderId,
      p_expected_amount: captured.amount ?? null,
      p_expected_currency: captured.currency || "INR",
      p_razorpay_payment_id: captured.id,
    })
    if (error) return { error: error.message }
    return data as { action?: string; error?: string; skipped?: boolean } | null
  },
  // Guarded on the row still being 'pending': a payment confirmed by a webhook
  // between our read and this write must win, never be clobbered.
  markExpired: async (paymentId) => {
    const { data, error } = await supabase
      .from("payments")
      .update({ status: "failed", updated_at: new Date().toISOString() })
      .eq("id", paymentId)
      .eq("status", "pending")
      .select("id")
    if (error) {
      console.error(`Failed to expire payment ${paymentId}:`, error)
      return false
    }
    return Boolean(data?.length)
  },
  cancelRegistration: async (registrationId) => {
    await supabase
      .from("registrations")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", registrationId)
      .eq("status", "pending")
  },
  releaseCoupon: async () => {
    // Legacy per-counter release removed. The central expiry sweep releases
    // order-linked reservations and capacity exactly once.
  },
  audit: async (action, paymentId, details) => {
    await supabase.from("payment_audit_log").insert({
      action,
      payment_id: paymentId,
      details,
    })
  },
}

// Attempts a Razorpay refund for a payment that must go back to the customer.
// Claim-guarded by _shared/refunds.attemptRefund: concurrent callers (cancel
// flows, this job) serialize on the payment and exactly one issues the refund;
// the wallet clawback runs once inside complete_payment_refund.
async function processRefund(paymentId: string, amount: number, reason: string): Promise<boolean> {
  const { data: payment } = await supabase
    .from("payments")
    .select("id, razorpay_payment_id, refund_attempt_count, registration_id, amount, platform_fee, organizer_share")
    .eq("id", paymentId)
    .single()

  if (!payment) return false

  // attemptRefund throws when the payment is not refundable or the provider
  // refused after a provider re-check; conflict/already_refunded are clean
  // no-ops so concurrent refunders never double-refund.
  const outcome = await attemptRefund(supabase, payment, amount, reason)
  if (outcome.status === "conflict" || outcome.status === "already_refunded") return false

  if (Number(payment.platform_fee ?? 0) > 0) {
    // Policy: the platform keeps its fee whenever the customer actually got a
    // ticket (booking confirmed -> organizer_share is set). The fee is only
    // refunded when the booking was never confirmed (capacity_full / capture on
    // an already-cancelled booking). Record the matching audit action instead
    // of always claiming the commission was reversed — a customer self-cancel
    // retry keeps the fee, so it must log platform_fee_kept.
    const feeRefunded = payment.organizer_share == null
    await supabase.from("payment_audit_log").insert({
      action: feeRefunded ? "commission_reversed" : "platform_fee_kept",
      payment_id: payment.id,
      details: feeRefunded
        ? {
            commission_amount: payment.platform_fee,
            reason,
            note: `Platform commission zeroed — customer refunded the full ${rupees(Number(payment.amount))} including our fee`,
          }
        : {
            fee_amount: payment.platform_fee,
            reason,
            note: `Platform fee kept — ₹${(Number(payment.platform_fee) / 100).toFixed(2)} booking fee retained; ${rupees(Number(payment.amount) - Number(payment.platform_fee))} refunded to customer`,
          },
    })
  }
  return true
}

// Records the terminal "out of retries" state exactly once per payment. The
// audit row is the dedupe gate; the alert is per-payment so one customer's
// failure does not hide another's (recordAlert used to dedupe by title only).
async function flagExhausted(
  paymentId: string,
  attempts: number,
  note?: string,
): Promise<boolean> {
  return await flagRefundExhausted(
    { paymentId, attempts, note },
    {
      // The database keeps one notice per refund (REC-11): insertAudit is the
      // gate, so a failed read or a second run can never send it twice.
      hasAudit: () => Promise.resolve(false),
      insertAudit: async (id, attempts, note) => {
        const { error } = await supabase.from("payment_audit_log").insert({
          action: "refund_retry_exhausted",
          payment_id: id,
          details: { note, attempts, refund_key: await refundKey(id) },
        })
        if (error?.code === "23505") return false
        if (error) {
          console.error(`Failed to record refund_retry_exhausted for ${id}:`, error)
          return false
        }
        return true
      },
      alert: async (id, attempts, note) => {
        await recordAlert(supabase, {
          severity: "critical",
          category: "payment",
          title: "Refund retries exhausted for payment",
          dedupeKey: `refund_retry_exhausted:${await refundKey(id)}`,
          details: { payment_id: id, attempts, note },
        })
      },
      notify: async (id, attempts, note) => {
        const { data: pay } = await supabase
          .from("payments")
          .select("registration_id, amount, refund_amount_due")
          .eq("id", id)
          .maybeSingle()
        if (!pay?.registration_id) return
        const { data: reg } = await supabase
          .from("registrations")
          .select("user_id, event_id, events!inner(title)")
          .eq("id", pay.registration_id)
          .maybeSingle()
        if (!reg?.user_id) return

        const amount = Number(pay.refund_amount_due ?? pay.amount ?? 0)
        const amountText = rupees(amount)
        const eventTitle = (reg as any).events?.title ?? "your booking"

        await supabase.from("notifications").insert({
          user_id: reg.user_id,
          type: "refund_needs_attention",
          title: "Your refund is taking longer than expected",
          body: `Your refund of ${amountText} for "${eventTitle}" has not gone through yet. Our team is working on it. It will be sent to your original payment method, and you do not need to do anything.`,
          payload: {
            payment_id: id,
            registration_id: pay.registration_id,
            event_id: reg.event_id,
            amount,
            attempts,
            note,
          },
        })

        try {
          const { data: profile } = await supabase
            .from("profiles")
            .select("email, first_name")
            .eq("id", reg.user_id)
            .maybeSingle()
          if (profile?.email) {
            const greeting = profile.first_name ? `Hi ${profile.first_name},` : "Hi,"
            await sendChigzoEmail(
              profile.email,
              `Your refund for "${eventTitle}" is taking longer than expected`,
              [
                greeting,
                "",
                `Your refund of ${amountText} for "${eventTitle}" has not gone through yet. Our team is working on it.`,
                "",
                "It will be sent to your original payment method. You do not need to do anything, and we will never ask for your bank or UPI details for this refund.",
                "",
                "— Chigzo Support",
              ].join("\n"),
            )
          }
        } catch (e) {
          // Never block reconciliation on a notification failure.
          console.error("refund-exhausted email failed:", e instanceof Error ? e.message : String(e))
        }
      },
    },
  )
}

/** Names one refund. A payment row is reused after a rebooking; its refund history row is not. */
async function refundKey(paymentId: string): Promise<string> {
  const { data, error } = await supabase
    .from("payment_refund_history")
    .select("id")
    .eq("payment_id", paymentId)
    .order("created_at", { ascending: false })
    .limit(1)
  if (error) throw error
  return data?.[0]?.id ?? paymentId
}

// Rows already at the cap are excluded by the retry query below, so without
// this sweep a row pushed to 5 by the provider-sync branch or the webhook would
// sit there forever with no refund_retry_exhausted record and no alert.
async function flagExhaustedRefunds(): Promise<number> {
  const { data: rows, error } = await supabase
    .from("payments")
    .select("id, refund_status, razorpay_refund_id, refund_attempt_count, updated_at")
    .in("status", ["refunded", "failed", "success"])
    .or("refund_status.in.(requested,pending,failed,queued),and(refund_status.is.null,refund_reason.not.is.null)")
    .gte("refund_attempt_count", REFUND_ATTEMPT_CAP)

  if (error) {
    console.error("Refund exhaustion sweep failed:", error)
    return 0
  }

  let flagged = 0
  for (const row of rows ?? []) {
    if (!shouldFlagExhausted(row)) continue
    if (await flagExhausted(row.id, Number(row.refund_attempt_count ?? REFUND_ATTEMPT_CAP))) {
      flagged++
    }
  }
  return flagged
}

// Refunds owed to customers whose payment reached us but could never be
// confirmed (e.g. event cancelled after capture). Capped retries — the
// webhook keeps the real refund state in sync; 5 failed attempts flag the
// payment for manual follow-up via the refund_retry_exhausted audit action.
async function retryPendingRefunds(): Promise<number> {
  // Surface rows that already reached the cap before this cycle.
  let handled = await flagExhaustedRefunds()

  const { data: dueRefunds, error: dueErr } = await supabase
    .from("payments")
    .select("id, refund_status, refund_attempt_count, razorpay_refund_id, amount, refunded_amount, refund_amount_due, refund_reason, updated_at, status")
    // 'refunded': cancellation refund failed. 'failed': money captured but
    // never confirmed (event cancelled) - owed back to the customer.
    // 'success': money captured AND refund attempt already failed - the
    // retry must NOT skip these, or the customer is stranded forever.
    .in("status", ["refunded", "failed", "success"])
    .or("refund_status.in.(requested,pending,failed,queued),and(refund_status.is.null,refund_reason.not.is.null)")
    .lt("refund_attempt_count", REFUND_ATTEMPT_CAP)
    // Recooldown: skip rows being re-ordered by create-payment (it bumps
    // updated_at) so we never refund a freshly-captured payment twice.
    .lt("updated_at", new Date(Date.now() - 15 * 60 * 1000).toISOString())

  if (dueErr) throw dueErr

  for (const pay of dueRefunds || []) {
    try {
      // A refund already accepted by Razorpay (we hold its id) is synced from
      // the provider, never re-issued. Without this, a refund the provider is
      // still settling ('pending'/'initiated') - or one an older flow left as
      // 'pending' - stays pending forever: claim_payment_refund answers
      // already_refunded, so processRefund would be a silent no-op.
      const inFlight = pay.refund_status === "queued" ||
        pay.refund_status === "pending" ||
        pay.refund_status === "requested"
      if (inFlight && pay.razorpay_refund_id) {
        const refund = await razorpayGet(`refunds/${pay.razorpay_refund_id}`).catch(() => null)
        if (refund?.status === "processed") {
          // Close the customer debt and debit the organizer share exactly once.
          await settleRefund(
            supabase,
            pay.id,
            pay.razorpay_refund_id,
            "processed",
            refund.amount ?? pay.refunded_amount ?? pay.amount,
          )
          handled++
          continue
        }
        if (isProviderRefundDead(refund?.status)) {
          // claim_payment_refund already counted this attempt when it was
          // issued; incrementing again here would shrink the real retry budget.
          const attempts = Number(pay.refund_attempt_count ?? 0)
          // Keep the debt (customer still owed).
          await markRefundFailed(supabase, pay.id, pay.razorpay_refund_id, refund?.amount ?? pay.refund_amount_due ?? pay.amount)
          // This path can reach the cap too; record it here, not only in the
          // catch block below.
          if (attempts >= REFUND_ATTEMPT_CAP) {
            await flagExhausted(pay.id, attempts)
          }
          handled++
          continue
        }
        // Still in flight at the provider (or the lookup failed). A refund that
        // never settles must not disappear quietly.
        if (refundPendingTooLong(pay.updated_at)) {
          await recordAlert(supabase, {
            severity: "warning",
            category: "payment",
            title: "Refund still pending at Razorpay after 24h",
            dedupeKey: `refund_pending_24h:${pay.id}`,
            details: {
              payment_id: pay.id,
              razorpay_refund_id: pay.razorpay_refund_id,
              refund_status: pay.refund_status,
            },
          })
        }
        continue
      }

      // No provider refund yet, or the last one failed: issue/retry one.
      // POLICY INTEGRITY: refundRetryPlan uses the persisted owed amount and
      // cancellation type — never re-derives. A failed confirmed-booking
      // refund retries exactly the persisted ticket amount (platform fee
      // excluded); a never-confirmed capture retries the full persisted amount.
      const { amount: retryAmount, reason: retryReason } = refundRetryPlan(pay)
      if (await processRefund(pay.id, retryAmount, retryReason)) handled++
    } catch (err) {
      console.error(`Refund retry failed for ${pay.id}:`, err)

      if (err instanceof RefundNotPossibleError) {
        // A permanent precondition: retrying will never succeed. Flag it once
        // instead of alerting every cycle forever.
        await flagExhausted(
          pay.id,
          Number(pay.refund_attempt_count ?? 0),
          `Unable to start a refund: ${err.message}`,
        )
        continue
      }

      await recordAlert(supabase, {
        severity: "warning",
        category: "payment",
        title: "Refund retry failed for payment",
        dedupeKey: `refund_retry_failed:${pay.id}`,
        details: { payment_id: pay.id, error: err instanceof Error ? err.message : String(err) },
      })
      const { data: after } = await supabase
        .from("payments")
        .select("refund_attempt_count")
        .eq("id", pay.id)
        .single()
      const attempts = after?.refund_attempt_count ?? Number(pay.refund_attempt_count ?? 0)
      if (attempts >= REFUND_ATTEMPT_CAP) {
        await flagExhausted(pay.id, attempts)
      }
    }
  }
  return handled
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, x-reconcile-secret" })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  // Throttle before the secret check so a flood of bad-secret calls cannot spam
  // the critical alert stream. The legitimate cron runs once per few minutes.
  const rl = await checkRateLimit(getClientIp(req), "reconcile-payments")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  if (!(await workerAuthorized("reconcile-payments", req.headers.get("x-reconcile-secret"), RECONCILE_SECRET))) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }

  // Cron starts a run every minute; a slow one is not joined by a second.
  const { data: mine, error: leaseError } = await supabase.rpc("start_worker_run", { p_worker: "reconcile-payments" })
  if (!leaseError && mine === false) {
    return new Response(JSON.stringify({ skipped: "already running" }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }

  try {
    let totalActions = 0
    // DEP-8. What does not fit in this run is first in line for the next one.
    const BATCH = 100
    const startedAt = Date.now()
    const outOfTime = () => Date.now() - startedAt > 40_000

    // Close checkouts that never reached Razorpay, and release anything past the
    // in-flight bound. Orders Razorpay knows are decided in Step 1.
    const { data: expiredOrders, error: expireErr } = await supabase.rpc("expire_checkout_reservations", { p_limit: 500 })
    if (expireErr || Number(expiredOrders?.skipped ?? 0) > 0) {
      if (expireErr) console.error("expire_checkout_reservations failed:", expireErr)
      else console.warn(`expire_checkout_reservations skipped ${expiredOrders.skipped} row(s) until the next run`)
    }
    if (expireErr) {
      await recordAlert(supabase, {
        severity: "warning",
        category: "payment",
        title: "Checkout reservation expiry sweep failed",
        details: { error: expireErr.message },
      })
    } else if (expiredOrders?.expired) {
      totalActions += Number(expiredOrders.expired)
    }

    // --- Step 1a: Recover order-creation timeouts by receipt ---
    const { data: uncertainOrders, error: uncertainErr } = await supabase
      .from("payment_orders")
      .select("id, payment_id, receipt, created_at")
      // "unknown" and still without an id: the request died before Razorpay answered.
      .or(`provider_status.eq.uncertain,and(provider_status.eq.unknown,razorpay_order_id.is.null,created_at.lt.${new Date(Date.now() - 2 * 60 * 1000).toISOString()})`)
      .in("local_status", ["creating", "active", "provider_uncertain", "expired"])
      .order("created_at", { ascending: true })
      .limit(BATCH)
    if (uncertainErr) {
      console.error("uncertain order recovery query failed:", uncertainErr)
    } else {
      for (const row of uncertainOrders ?? []) {
        if (outOfTime()) break
        try {
          const result = await razorpayGet(`orders?receipt=${encodeURIComponent(row.receipt)}&count=10`)
          const found = (Array.isArray(result?.items) ? result.items : []).find((o: any) => o?.receipt === row.receipt)
          if (found?.id) {
            await supabase.rpc("attach_payment_order_id", { p_order_id: row.id, p_razorpay_order_id: found.id })
            totalActions++
          } else if (Date.now() - new Date(row.created_at).getTime() > 2 * 60 * 1000) {
            await supabase.rpc("fail_payment_order", { p_order_id: row.id, p_reason: "recovery_not_found" })
            totalActions++
          }
        } catch (recoveryErr) {
          console.error(`Uncertain order recovery failed for ${row.id}:`, recoveryErr)
        }
      }
    }

    // --- Step 1b: Retry capture-only refund obligations (extra captures) ---
    const { data: captureRefundRows, error: captureRefundErr } = await supabase
      .from("payment_refund_history")
      .select("id, payment_id, payment_order_id, refund_amount, refund_reason, refund_status, refund_attempt_count, refund_claim_at, razorpay_payment_id")
      .eq("source", "extra_capture")
      .in("refund_status", ["failed", "requested", "pending", "queued"])
      .order("updated_at", { ascending: true })
      .limit(BATCH)
    if (captureRefundErr) {
      console.error("capture refund retry query failed:", captureRefundErr)
    } else {
      for (const row of captureRefundRows ?? []) {
        if (outOfTime()) break
        const claimAt = row.refund_claim_at ? new Date(row.refund_claim_at).getTime() : 0
        if (["requested", "pending", "queued"].includes(String(row.refund_status)) && claimAt > Date.now() - 15 * 60 * 1000) {
          continue
        }
        if (!row.payment_order_id || !row.razorpay_payment_id) continue
        try {
          const result = await refundExtraCapture(supabase, {
            paymentId: row.payment_id,
            paymentOrderId: row.payment_order_id,
            razorpayPaymentId: row.razorpay_payment_id,
            amount: Number(row.refund_amount ?? 0),
            reason: String(row.refund_reason ?? "duplicate_capture"),
          })
          if (result.ok) totalActions++
        } catch (extraErr) {
          console.error(`Capture refund retry failed for obligation ${row.id}:`, extraErr)
        }
      }
    }

    // --- Step 1: Ask Razorpay about every order that could still collect money,
    // live, expired or replaced. A capture becomes a booking or a full refund;
    // an attempt in progress keeps its seat for a bounded time; only an answer
    // of "nothing paid" closes the checkout as unpaid.
    const { data: ordersToVerify, error: verifyErr } = await supabase.rpc("list_checkout_orders_to_verify", { p_limit: 100 })
    if (verifyErr) throw verifyErr
    const queue = [...(ordersToVerify ?? [])]
    const verifyOne = async (row: any) => {
      const order = { id: row.order_id, payment_id: row.payment_id, razorpay_order_id: row.razorpay_order_id }
      const details = { payment_id: order.payment_id, razorpay_order_id: order.razorpay_order_id }
      try {
        const outcome = await checkCheckoutOrder(supabase, order)
        if (outcome.state === "confirmed" || outcome.state === "refund") {
          totalActions++
          await recordAlert(supabase, {
            severity: "warning",
            category: "payment",
            title: outcome.state === "confirmed"
              ? "Payment confirmed by reconcile — webhook delivery missed"
              : "Unfulfillable payment found by reconcile — full refund started",
            dedupeKey: `reconcile_${outcome.state}:${order.id}`,
            details: { ...details, reason: outcome.state === "refund" ? outcome.reason : undefined },
          })
        } else if (outcome.state === "unreachable" && Date.now() - new Date(row.expires_at).getTime() > 30 * 60 * 1000) {
          await recordAlert(supabase, {
            severity: "warning",
            category: "payment",
            title: "Razorpay gives no answer for an expired checkout order",
            dedupeKey: `checkout_unverified:${order.id}`,
            details,
          })
        }
      } catch (err) {
        console.error(`Checkout verification failed for order ${order.id}:`, err)
        await recordAlert(supabase, {
          severity: "warning",
          category: "payment",
          title: "Reconcile failed to resolve a checkout order",
          dedupeKey: `reconcile_error:${order.id}`,
          details: { ...details, error: err instanceof Error ? err.message : String(err) },
        })
      }
    }
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let row = queue.shift(); row; row = queue.shift()) await verifyOne(row)
    }))

    // --- Step 1-legacy: pending payments from before payment_orders existed ---
    // G-01: ask Razorpay first, always. A payment is given up on only when the
    // provider proves no money was captured — never merely because it is old.
    // Captured payments are confirmed (or refunded when the event is gone),
    // even when they are hours old. The 2-minute floor catches a lost
    // payment.captured webhook long before the user gives up on the spinner.
    const { data: stalePayments, error: queryErr } = await supabase
      .from("payments")
      .select("id, razorpay_order_id, registration_id, coupon_id, created_at")
      .eq("status", "pending")
      .is("active_payment_order_id", null)
      .not("razorpay_order_id", "is", null)
      .is("deleted_at", null)
      .lt("created_at", new Date(Date.now() - 2 * 60 * 1000).toISOString())

    if (queryErr) throw queryErr

    for (const pay of stalePayments || []) {
      const { data: alreadyConfirmed } = await supabase
        .from("payment_audit_log")
        .select("id")
        .eq("payment_id", pay.id)
        .eq("action", "payment_confirmed")
        .maybeSingle()

      if (alreadyConfirmed) continue

      try {
        const outcome = await resolvePendingPayment(pay, pendingDeps)

        switch (outcome.action) {
          case "confirmed":
            // Reconcile confirmed it from Razorpay — this payment.captured
            // webhook never reached us. That is exactly the failure we want
            // to SEE (the Oct 12 outage class), not silently repair.
            await recordAlert(supabase, {
              severity: "warning",
              category: "payment",
              title: "Payment confirmed by reconcile — webhook delivery missed",
              dedupeKey: `payment_confirmed_missed_webhook:${pay.id}`,
              details: {
                payment_id: pay.id,
                razorpay_order_id: pay.razorpay_order_id,
                note: "payment.captured webhook was not delivered; order resolved via Razorpay query. Check the Razorpay webhook configuration.",
              },
            })
            console.log(`Reconciled payment ${pay.id} — captured via Razorpay, confirmed`)
            totalActions++
            break

          case "refund_required":
            // Money was captured but the event was cancelled (or capacity
            // vanished). Refund now — the customer keeps nothing.
            try {
              if (await processRefund(pay.id, outcome.amount, "reconcile_event_cancelled")) {
                totalActions++
              }
            } catch (refundErr) {
              console.error(`Auto-refund failed for ${pay.id}:`, refundErr)
              await recordAlert(supabase, {
                severity: "warning",
                category: "payment",
                title: "Auto-refund failed for payment",
                dedupeKey: `auto_refund_failed:${pay.id}`,
                details: {
                  payment_id: pay.id,
                  error: refundErr instanceof Error ? refundErr.message : String(refundErr),
                },
              })
            }
            break

          case "expired":
            await recordAlert(supabase, {
              severity: "warning",
              category: "payment",
              title: "Reconcile gave up on stale pending payment",
              dedupeKey: `reconcile_gave_up:${pay.id}`,
              details: {
                payment_id: pay.id,
                razorpay_order_id: pay.razorpay_order_id,
                note: `Pending >${Math.round(PENDING_GIVE_UP_AFTER_MS / 60000)}m and Razorpay confirms no payment was captured — registration cancelled; manual review required`,
              },
            })
            totalActions++
            break

          case "manual":
            await recordAlert(supabase, {
              severity: "warning",
              category: "payment",
              title: "Reconcile needs manual review for a pending payment",
              dedupeKey: `reconcile_manual:${pay.id}`,
              details: {
                payment_id: pay.id,
                razorpay_order_id: pay.razorpay_order_id,
                reason: outcome.reason,
                error: outcome.error,
              },
            })
            break

          case "already_confirmed":
          case "wait":
            if (outcome.action === "wait" && outcome.reason && outcome.reason !== "race_lost") {
              console.error(`Reconcile could not resolve payment ${pay.id}: ${outcome.reason}`)
            }
            break
        }
      } catch (err) {
        console.error(`Reconcile failed for payment ${pay.id} — skipping, will retry next cycle:`, err)
        await recordAlert(supabase, {
          severity: "warning",
          category: "payment",
          title: "Reconcile failed to resolve a pending payment",
          dedupeKey: `reconcile_error:${pay.id}`,
          details: {
            payment_id: pay.id,
            error: err instanceof Error ? err.message : String(err),
          },
        })
      }
    }

    // --- Step 2: Cancel stale pending registrations without payments ---
    const { data: cancelResult, error: staleError } = await supabase.rpc("cancel_stale_pending")
    if (staleError) {
      await recordAlert(supabase, {
        severity: "warning",
        category: "payment",
        title: "Clearing unpaid bookings failed",
        details: { error: staleError.message },
      })
    }
    if (cancelResult) totalActions += cancelResult

    // --- Step 3c: Retry refunds owed to customers (pending/failed/queued
    // on our side), capped at 5 attempts -> refund_retry_exhausted flags the
    // payment for manual follow-up. Refund webhooks keep the truth in sync.
    totalActions += await retryPendingRefunds()

    // --- Step 3d: Recover organizer clawbacks that were short at settlement
    // time (the customer was refunded; the wallet did not have enough yet).
    const { data: clawbackRetry, error: clawbackErr } = await supabase.rpc(
      "retry_refund_clawbacks",
      { p_limit: BATCH },
    )
    if (clawbackErr) {
      console.error("retry_refund_clawbacks failed:", clawbackErr)
      await recordAlert(supabase, {
        severity: "warning",
        category: "payment",
        title: "Refund clawback retry failed",
        details: { error: clawbackErr.message },
      })
    } else if (clawbackRetry?.debited) {
      totalActions += Number(clawbackRetry.debited)
    }

    // --- Step 4: Wallet/journal drift watchdog (REC-4/8/9) ---
    // Compares every community's stored wallet to the sum of its organizer
    // journal legs and opens one deduplicated critical alert per true mismatch
    // (auto-resolving when it balances again). Legitimate negative wallets,
    // reserves and open obligations are not drift — the journal already
    // reflects them, so they read healthy.
    const { data: driftResult, error: driftErr } = await supabase.rpc("detect_wallet_journal_drift")
    if (driftErr) {
      console.error("detect_wallet_journal_drift failed:", driftErr)
      await recordAlert(supabase, {
        severity: "warning",
        category: "ops",
        title: "Wallet/journal drift check failed",
        details: { error: driftErr.message },
      })
    } else if (driftResult) {
      totalActions += Number(driftResult.alerts_opened ?? 0) + Number(driftResult.alerts_resolved ?? 0)
    }

    // --- Step 5: Reconciliation discrepancy alert surface (REC-2/5/8/9) ---
    // The full reconciliation scan is heavier than the per-minute drift check,
    // so run it about every 10 minutes. It turns payment/refund/settlement
    // discrepancies (duplicate/stuck/mismatch captures, over-refunds, pending
    // payouts exceeding the wallet, …) into deduplicated alerts that
    // auto-resolve when the discrepancy clears.
    if (new Date().getMinutes() % 10 === 0) {
      const { data: reconResult, error: reconErr } = await supabase.rpc(
        "detect_reconciliation_discrepancies",
        { p_batch_limit: 2000 },
      )
      if (reconErr) {
        console.error("detect_reconciliation_discrepancies failed:", reconErr)
        await recordAlert(supabase, {
          severity: "warning",
          category: "ops",
          title: "Reconciliation discrepancy scan failed",
          details: { error: reconErr.message },
        })
      } else if (reconResult) {
        totalActions += Number(reconResult.alerts_opened ?? 0) + Number(reconResult.alerts_resolved ?? 0)
      }
    }

    // --- Step 5b: Chargeback detection via Razorpay disputes polling ---
    // (WAL-21 / LED-12 / PAY-13 basic scope): detect provider disputes, record
    // the actual money movement once (Chigzo's loss, never the
    // organizer's) and alert. Idempotent per dispute id; failure-isolated so a
    // provider hiccup never stops the rest of the job. ~10-min cadence.
    if (new Date().getMinutes() % 10 === 0) {
      try {
        const disputes = await razorpayGet<{ items?: any[] }>("disputes?count=100")
        for (const d of disputes?.items ?? []) {
          if (!d?.id || !(Number(d.amount) > 0)) continue
          const { error: cbErr } = await supabase.rpc("record_chargeback", {
            p_dispute_id: String(d.id),
            p_razorpay_payment_id: d.payment_id ?? null,
            p_amount: Number(d.amount),
            p_status: d.status ?? null,
            p_reason: d.reason_code ?? d.reason_description ?? null,
            p_raw: d,
          })
          if (cbErr) console.error("record_chargeback failed:", d.id, cbErr.message)
          else totalActions++
        }
      } catch (err) {
        // No disputes endpoint access / provider error — isolate and alert.
        console.error("chargeback poll failed:", err)
        await recordAlert(supabase, {
          severity: "warning",
          category: "ops",
          title: "Chargeback (disputes) poll failed",
          details: { error: err instanceof Error ? err.message : String(err) },
        })
      }
    }

    // --- Step 5c: Refunds made at Razorpay whose webhook never arrived (LED-3) ---
    if (new Date().getMinutes() % 10 === 5) {
      try {
        totalActions += await sweepUnexpectedRefunds(supabase)
      } catch (err) {
        console.error("refund sweep failed:", err)
        await recordAlert(supabase, {
          severity: "warning",
          category: "ops",
          title: "Refund sweep at Razorpay failed",
          details: { error: err instanceof Error ? err.message : String(err) },
        })
      }
    }

    // --- Step 5c2: Every payment at Razorpay against the journal (LED 14, REC 1),
    // and refunds that came back after the customer had booked again (REF 17) ---
    if (new Date().getMinutes() % 10 === 7) {
      for (const [what, run] of [
        ["Comparing payments with Razorpay failed", async () => void await comparePayments(supabase)],
        ["Sending a returned refund again failed", async () => { totalActions += await resendReturnedRefunds(supabase) }],
      ] as const) {
        try {
          await run()
        } catch (err) {
          console.error(what, err)
          await recordAlert(supabase, {
            severity: "warning",
            category: "ops",
            title: what,
            details: { error: err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err) },
          })
        }
      }
    }

    // --- Step 5d: Payments Razorpay has sent to the bank, and what it charged ---
    if (new Date().getMinutes() % 10 === 3) {
      try {
        const { data: due, error: dueErr } = await supabase.rpc("settlements_outstanding")
        if (dueErr) throw dueErr
        if (due?.since) {
          await importSettlements(due.since, {
            get: (path) => razorpayGet(path),
            save: async (items) => {
              const { data, error } = await supabase.rpc("record_provider_settlements", { p_items: items })
              if (error) throw error
              totalActions += Number(data?.settled ?? 0)
            },
          })
        }
        if (Number(due?.overdue ?? 0) > 0) {
          await recordAlert(supabase, {
            severity: "warning",
            category: "payment",
            title: "Razorpay has not settled a payment for over 7 days",
            details: { payments: due.overdue, since: due.since },
          })
        }
      } catch (err) {
        console.error("settlement import failed:", err)
        await recordAlert(supabase, {
          severity: "warning",
          category: "ops",
          title: "Reading Razorpay settlements failed",
          details: { error: err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err) },
        })
      }
    }

    // --- Step 6: Cleanup old processed webhook records (keep last 7 days) ---
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const { data: deleteResult } = await supabase
      .from("processed_webhooks")
      .delete()
      .lt("processed_at", weekAgo)

    if (deleteResult) totalActions++

    await recordWorkerRun("reconcile-payments")
    return new Response(JSON.stringify({ reconciled: totalActions }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  } catch (err) {
    console.error("reconcile-payments error:", err)
    await recordWorkerRun("reconcile-payments", err)
    await recordAlert(supabase, {
      severity: "critical",
      category: "payment",
      title: "reconcile-payments unhandled error",
      details: { error: err instanceof Error ? err.message : String(err) },
    })
    return new Response(JSON.stringify({ error: "Reconciliation failed" }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }
})
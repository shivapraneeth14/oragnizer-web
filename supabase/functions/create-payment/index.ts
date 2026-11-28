import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { platformFeeForTicket } from "../_shared/fees.ts"
import { checkPolicyAcknowledgement, hasConsentRecord, TRANSACTION_POLICY_VERSION } from "../_shared/consent.ts"
import {
  clearRefundFieldsForRequote,
  paymentNonRequotableReason,
  restoreRegistrationIfCancelled,
  revertRegistrationToCancelled,
} from "../_shared/payments.ts"
import { attemptRefund, customerOwedAmount } from "../_shared/refunds.ts"
import { isDeletionPending, deletionPendingResponse } from "../_shared/deletion.ts"
import { razorpayGet, razorpayPost } from "../_shared/razorpay.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
}

async function createRazorpayOrder(amount: number, registrationId: string) {
  // Key includes the receipt (registration + attempt) so a re-quote with a
  // different amount can never be answered with the stale order.
  const idempotencyKey = `order_${registrationId}`
  const body = { amount, currency: "INR", receipt: registrationId }
  const result = await razorpayPost("orders", body, { idempotencyKey })
  if (!result || !result.id) {
    throw new Error("Razorpay returned an invalid order response")
  }
  return result
}

// "Path C": if the pending order is actually paid and captured, CONFIRM the
// registration (money already moved) instead of reusing a dead order.
// One durable acknowledgement per payment row. Retries reuse the row instead
// of writing duplicates. This must run BEFORE a live Razorpay order is created.
async function recordPaymentAcknowledgement(
  paymentId: string,
  details: Record<string, unknown>,
) {
  const { data: priorAck, error: priorAckError } = await supabase
    .from("payment_audit_log")
    .select("id")
    .eq("action", "payment_policy_ack")
    .eq("payment_id", paymentId)
    .limit(1)
    .maybeSingle()
  if (priorAckError) throw priorAckError
  if (priorAck) return

  const { error: ackError } = await supabase.from("payment_audit_log").insert({
    action: "payment_policy_ack",
    payment_id: paymentId,
    details: {
      acknowledged: true,
      policy_version: TRANSACTION_POLICY_VERSION,
      ...details,
    },
  })
  if (ackError) throw ackError
}

async function confirmPaidOrder(paymentId: string, orderId: string): Promise<{ confirmed: boolean } | null> {
  try {
    const order = await razorpayGet(`orders/${orderId}`)
    if (order.status !== "paid" || (order.amount_paid || 0) <= 0) return null

    const payBody = await razorpayGet(`orders/${orderId}/payments`)
    const captured = payBody?.items?.find((p: any) => p.status === "captured")
    if (!captured) return null

    const { error: updateErr } = await supabase.from("payments").update({ razorpay_payment_id: captured.id }).eq("id", paymentId)
    if (updateErr) throw updateErr
    const { data: confirmResult, error: confirmErr } = await supabase
      .rpc("confirm_payment", {
        p_payment_id: paymentId,
        p_expected_amount: captured.amount,
        p_expected_currency: captured.currency || "INR",
        p_razorpay_payment_id: captured.id,
      })
    if (confirmErr) throw confirmErr
    if (confirmResult?.error) throw new Error(confirmResult.error)
    if (confirmResult?.action === "refund_required") return { confirmed: false }
    return { confirmed: true }
  } catch (err) {
    console.error(`confirmPaidOrder failed for payment ${paymentId}:`, err)
    return null
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.replace("Bearer ", "")
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "create-payment")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter)

    // Server-side consent backstop: no payment without a recorded policy
    // consent (see _shared/consent.ts). Version re-prompting is the client
    // consent gate's job — any recorded version satisfies this check.
    if (!(await hasConsentRecord(supabase, user.id))) {
      return new Response(JSON.stringify({ error: "Please accept the Privacy Policy and Terms of Service to continue." }), { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    if (await isDeletionPending(supabase, user.id)) return deletionPendingResponse(req)

    const body = await req.json()
    const ack = checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)
    if (!ack.ok) return new Response(JSON.stringify({ error: ack.error }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { event_id, coupon_code } = body
    const ackSource = ack.source
    if (!event_id) return new Response(JSON.stringify({ error: "event_id is required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { data: event, error: eventErr } = await supabase
      .from("events")
      .select("id, price, status, deleted_at, capacity, booked_count, title, community_id, start_date")
      .eq("id", event_id)
      .single()

    if (eventErr || !event) return new Response(JSON.stringify({ error: "Event not found" }), { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.deleted_at) return new Response(JSON.stringify({ error: "Event has been deleted" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.status === "cancelled") return new Response(JSON.stringify({ error: "Event has been cancelled" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.status === "completed") return new Response(JSON.stringify({ error: "Event has ended" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.status !== "published") return new Response(JSON.stringify({ error: "Event is not available" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.start_date && new Date(event.start_date) < new Date()) return new Response(JSON.stringify({ error: "Event has already started" }), { status: 410, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.capacity !== null && event.booked_count >= event.capacity) return new Response(JSON.stringify({ error: "Event is full" }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
    if (event.price <= 0) return new Response(JSON.stringify({ error: "Event is free" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const { data: community } = await supabase
      .from("communities")
      .select("id, commission_percent")
      .eq("id", event.community_id)
      .maybeSingle()

    const { data: existing } = await supabase
      .from("registrations")
      .select("id, status")
      .eq("event_id", event_id)
      .eq("user_id", user.id)
      .maybeSingle()

    const { data: existingPayment } = existing
      ? await supabase
          .from("payments")
          .select("id, razorpay_order_id, razorpay_payment_id, status, refund_status, refund_claim_state, refund_amount_due, refund_reason, refund_attempt_count, platform_fee, created_at, attempt_count, amount")
          .eq("registration_id", existing.id)
          .maybeSingle()
      : { data: null }

    // --- State-machine gate: a paid (or refunding) payment row must never be
    // demoted to pending, and a cancelled registration holding one must never
    // be resurrected. Check BEFORE any write.
    if (existingPayment) {
      let blockReason = paymentNonRequotableReason(existingPayment)

      // P3b recovery: a FAILED customer-cancellation refund must not lock the
      // customer out of rebooking forever ("already paid" while they hold no
      // booking and no money). Retry the outstanding refund on the spot at
      // the PERSISTED owed amount (ticket only — platform fee kept), using
      // the persisted cancellation type. Only customer-policy rows qualify;
      // organizer-policy failures are retried by reconcile at full amount.
      if (
        blockReason === "already_paid" &&
        existing?.status === "cancelled" &&
        existingPayment.refund_status === "failed" &&
        existingPayment.refund_claim_state !== "claimed" &&
        existingPayment.razorpay_payment_id &&
        (!existingPayment.refund_reason || existingPayment.refund_reason === "registration_cancellation")
      ) {
        const owed = existingPayment.refund_amount_due != null
          ? Number(existingPayment.refund_amount_due)
          : customerOwedAmount(existingPayment)
        try {
          // Claim-guarded exactly like every other refund path: if another
          // flow holds the claim we get a clean conflict, never a double
          // refund. On success/conflict the gate below re-evaluates on the
          // fresh row state.
          await attemptRefund(supabase, existingPayment, owed, existingPayment.refund_reason ?? "registration_cancellation")
        } catch (retryErr) {
          console.error("On-demand refund retry failed:", retryErr)
          // Still blocked — the clear message below tells the customer what
          // is happening; reconcile keeps retrying in the background.
        }
        const { data: refreshed } = await supabase
          .from("payments")
          .select("id, status, refund_status, refund_claim_state")
          .eq("id", existingPayment.id)
          .maybeSingle()
        if (refreshed) blockReason = paymentNonRequotableReason(refreshed)
      }

      if (blockReason) {
        const message = blockReason === "already_paid"
          ? "You have already paid for this event."
          : "A refund for your previous booking is being processed. You can rebook once it completes — we'll notify you."
        return new Response(JSON.stringify({ error: message, code: blockReason }), {
          status: 409,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        })
      }
    }

    const amount = event.price
    let ticket = amount
    let pendingCouponId: string | null = null

    if (coupon_code) {
      const { data: coupon } = await supabase
        .from("coupons")
        .select("id, discount_type, discount_value, valid_until")
        .eq("code", coupon_code)
        .eq("community_id", event.community_id)
        .maybeSingle()

      if (!coupon) {
        return new Response(JSON.stringify({ error: "Invalid coupon code" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }

      if (coupon.valid_until && new Date(coupon.valid_until) < new Date()) {
        return new Response(JSON.stringify({ error: "Coupon has expired" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }

      // Clamp server-side so a malformed coupon row can never over-discount.
      let discount = 0
      if (coupon.discount_type === "percentage") {
        const pct = Math.min(Math.max(Number(coupon.discount_value) || 0, 0), 100)
        discount = Math.floor(amount * pct / 100)
      } else {
        discount = Math.max(Math.min(Number(coupon.discount_value) || 0, amount), 0)
      }

      ticket = Math.max(amount - discount, 0)
      pendingCouponId = coupon.id
    }

    if (ticket <= 0) {
      return new Response(JSON.stringify({ error: "Coupon covers the full ticket. Register for free instead." }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }
    // Fee-on-top: charge = ticket + commission_percent of ticket (no GST).
    // Split persisted once, at order creation; confirm_payment reads it back.
    const fee = platformFeeForTicket(ticket, community?.commission_percent)
    const finalAmount = ticket + fee.total

    // --- Reuse a valid in-flight order (Path C: if the money already landed,
    // confirm instead of reusing — the success callback may have been lost).
    if (existingPayment && existingPayment.status === "pending" && existingPayment.razorpay_order_id) {
      const orderAge = Date.now() - new Date(existingPayment.created_at).getTime()
      // Only reuse the order if it was quoted at today's math (fee or price
      // may have changed since) — otherwise fall through and re-quote.
      const reusable = orderAge < 24 * 60 * 60 * 1000 && Number(existingPayment.amount) === finalAmount
      if (reusable) {
        const confirmed = await confirmPaidOrder(existingPayment.id, existingPayment.razorpay_order_id)
        if (confirmed?.confirmed) {
          return new Response(JSON.stringify({ exists: true, payment_status: "confirmed", registration_id: existing!.id }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
        if (confirmed !== null) {
          return new Response(JSON.stringify({ error: "Your payment was received but could not be confirmed. Payment will be refunded." }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
        // Order usable, not paid yet. Restore a cancelled booking ONLY here —
        // never before this point (the payment row may still be paid/refunding).
        await restoreRegistrationIfCancelled(supabase, existing!.id)
        return new Response(JSON.stringify({ registration_id: existing!.id, razorpay_order_id: existingPayment.razorpay_order_id, amount: finalAmount, platform_fee: fee.total, platform_fee_gst: fee.gst, ticket_price: ticket }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
      }
    }

    // Atomically reserve capacity hold (PAY-CONC-001, PAY-CONC-005)
    let holdResult: any = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: holdData, error: holdError } = await supabase.rpc("reserve_ticket_capacity", {
        p_event_id: event_id,
        p_user_id: user.id,
        p_hold_duration_seconds: 600,
      })

      if (holdError) {
        if (holdError.message?.includes("lock timeout") || holdError.code === "55P03") {
          if (attempt < 2) {
            const jitterMs = Math.floor(Math.random() * 100) + (attempt + 1) * 100
            await new Promise((r) => setTimeout(r, jitterMs))
            continue
          }
          return new Response(JSON.stringify({
            code: "high_demand_try_again",
            error: "This event is experiencing high demand. Please try again in a few seconds."
          }), { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "1", ...corsHeaders } })
        }
        throw holdError
      }

      holdResult = holdData
      break
    }

    if (!holdResult?.ok) {
      const errCode = holdResult?.error || "capacity_held"
      const status = (errCode === "event_not_found") ? 404
        : (errCode === "event_deleted" || errCode === "event_cancelled" || errCode === "event_started" || errCode === "event_unavailable") ? 410
        : 409
      return new Response(JSON.stringify({
        code: errCode,
        error: holdResult?.message || "All available tickets are currently held in checkout. Please try again in a few minutes."
      }), { status, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const registrationId: string = holdResult.registration_id

    // Helper: Resilient hold release with exponential backoff and audit trail
    async function safeReleaseHold(regId: string, evtId: string, reason: string): Promise<boolean> {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { error } = await supabase.rpc("release_ticket_capacity", { p_registration_id: regId })
          if (!error) return true
        } catch {
          // Retry after brief backoff
        }
        await new Promise((r) => setTimeout(r, (attempt + 1) * 100))
      }

      // Record failed release attempt to payment_audit_log for administrative reconciliation
      try {
        await supabase.from("payment_audit_log").insert({
          action: "hold_release_failed",
          details: {
            registration_id: regId,
            event_id: evtId,
            reason: reason,
            failed_at: new Date().toISOString(),
          },
        })
      } catch (auditErr) {
        console.error("Critical: Failed to log hold_release_failed audit entry:", auditErr)
      }
      return false
    }

    let couponId: string | null = null
    let couponClaimed = false

    if (pendingCouponId) {
      let claimResult: any = null
      let claimError: any = null
      try {
        const res = await supabase.rpc("claim_coupon", { p_coupon_id: pendingCouponId })
        claimResult = res.data
        claimError = res.error
      } catch (err) {
        claimError = err
      }

      // If coupon claiming definitively failed or errored:
      if (claimError || !claimResult?.claimed) {
        // Release ticket capacity hold immediately so event inventory is restored
        await safeReleaseHold(registrationId, event_id, "coupon_claim_exhausted")

        // DO NOT call release_coupon: this request never incremented the counter
        return new Response(JSON.stringify({
          error: "Coupon code has reached its usage limit",
          code: "coupon_exhausted"
        }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        })
      }

      couponId = pendingCouponId
      couponClaimed = true
    }

    const attemptCount = (existingPayment?.attempt_count ?? 0) + 1

    // From here any failure releases the claim — a rejected or crashed order
    // must never permanently burn a coupon use. A cancelled registration is
    // restored to pending only AFTER the order exists, and reverted if the
    // payment row cannot be persisted.
    let persistedPaymentId: string | undefined
    try {
      if (existingPayment) {
        // An old refunded/failed sale on this row is being replaced by a new
        // order — archive + clear the stale refund fields first.
        await clearRefundFieldsForRequote(supabase, existingPayment)
        const { error: updateError } = await supabase
          .from("payments")
          .update({
            razorpay_order_id: null,
            status: "pending",
            amount: finalAmount,
            platform_fee: fee.total,
            platform_fee_gst: null,
            coupon_id: couponId,
            attempt_count: attemptCount,
            created_at: new Date().toISOString(),
          })
          .eq("id", existingPayment.id)
        if (updateError) throw updateError
        persistedPaymentId = existingPayment.id
      } else {
        const { data: newPayment, error: insertError } = await supabase
          .from("payments")
          .insert({
            registration_id: registrationId,
            amount: finalAmount,
            platform_fee: fee.total,
            platform_fee_gst: null,
            status: "pending",
            coupon_id: couponId,
            attempt_count: attemptCount,
          })
          .select("id")
          .single()
        if (insertError) throw insertError
        if (!newPayment) throw new Error("Failed to create payment record")
        persistedPaymentId = newPayment.id
      }
    } catch (err) {
      // Payment row could not be persisted — the booking must not stay pending
      // with no payment row behind it.
      await revertRegistrationToCancelled(supabase, registrationId)
      await safeReleaseHold(registrationId, event_id, "payment_row_insert_failed")
      throw err
    }
    if (!persistedPaymentId) throw new Error("Failed to resolve payment record")

    // The proof is durable BEFORE any live order exists. A retry of the same
    // payment reuses the existing row instead of writing a duplicate.
    try {
      await recordPaymentAcknowledgement(persistedPaymentId, {
        source: ackSource,
        event_id,
        registration_id: registrationId,
        attempt_count: attemptCount,
      })
    } catch (err) {
      // No payment row may stay live without its acknowledgement record.
      await revertRegistrationToCancelled(supabase, registrationId)
      await safeReleaseHold(registrationId, event_id, "payment_ack_write_failed")
      throw err
    }

    try {
      const order = await createRazorpayOrder(finalAmount, `${registrationId}_${attemptCount}`)
      await restoreRegistrationIfCancelled(supabase, registrationId)
      const { error: orderLinkError } = await supabase
        .from("payments")
        .update({ razorpay_order_id: order.id, })
        .eq("id", persistedPaymentId)
      if (orderLinkError) {
        // The client never received this order; do not leave a live booking.
        await revertRegistrationToCancelled(supabase, registrationId)
        throw orderLinkError
      }

      return new Response(JSON.stringify({ registration_id: registrationId, razorpay_order_id: order.id, amount: finalAmount, platform_fee: fee.total, platform_fee_gst: fee.gst, ticket_price: ticket }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
    } catch (err: any) {
      if (err?.code === "23505") {
        // Concurrent double-tap: another request won the payment row. Release
        // THIS call's claim — the winner's claim is the one tied to the row.
        try {
          if (couponClaimed && couponId) await supabase.rpc("release_coupon", { p_coupon_id: couponId })
        } catch { /* best-effort */ }
        const { data: recovered } = await supabase
          .from("payments")
          .select("id, razorpay_order_id, status, refund_status, refund_claim_state")
          .eq("registration_id", registrationId)
          .single()
        if (recovered) {
          const winnerBlock = paymentNonRequotableReason(recovered)
          if (winnerBlock === "already_paid") {
            return new Response(JSON.stringify({ exists: true, payment_status: "confirmed", registration_id: registrationId }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
          }
          if (winnerBlock) {
            return new Response(JSON.stringify({ error: "Your payment is being refunded. You cannot pay again.", code: winnerBlock }), { status: 409, headers: { "Content-Type": "application/json", ...corsHeaders } })
          }
          return new Response(JSON.stringify({ registration_id: registrationId, razorpay_order_id: recovered.razorpay_order_id, amount: finalAmount, platform_fee: fee.total, platform_fee_gst: fee.gst, ticket_price: ticket }), { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } })
        }
      }
      // Any other failure (provider, insert) → release the claim if claimed, release hold, then rethrow.
      try {
        if (couponClaimed && couponId) await supabase.rpc("release_coupon", { p_coupon_id: couponId })
      } catch { /* best-effort */ }
      await safeReleaseHold(registrationId, event_id, "checkout_order_creation_failed")
      throw err
    }
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})
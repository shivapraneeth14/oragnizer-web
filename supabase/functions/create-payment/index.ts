import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { checkPolicyAcknowledgement, hasConsentRecord, TRANSACTION_POLICY_VERSION } from "../_shared/consent.ts"
import { paymentNonRequotableReason } from "../_shared/payments.ts"
import { attemptRefund, customerOwedAmount } from "../_shared/refunds.ts"
import { isDeletionPending, deletionPendingResponse } from "../_shared/deletion.ts"
import {
  RazorpayClientError,
  RazorpayTimeoutError,
  RazorpayUncertainOutcomeError,
  razorpayGet,
  razorpayPost,
} from "../_shared/razorpay.ts"
import {
  CouponValidationError,
  calculatePricing,
  getPricingConfig,
  presentQuote,
  resolveCouponForEvent,
} from "../_shared/coupons.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))


function jsonBase(body: unknown, status = 200, corsHeaders: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })
}

function receiptFor(paymentId: string, suffix: number): string {
  const compact = paymentId.replaceAll("-", "").slice(0, 18)
  return `c_${compact}_${suffix.toString(36)}`.slice(0, 40)
}

async function recordPaymentAcknowledgement(paymentId: string, details: Record<string, unknown>) {
  const { data: priorAck, error } = await supabase
    .from("payment_audit_log")
    .select("id")
    .eq("action", "payment_policy_ack")
    .eq("payment_id", paymentId)
    .limit(1)
    .maybeSingle()
  if (error) throw error
  if (priorAck) return
  const { error: ackError } = await supabase.from("payment_audit_log").insert({
    action: "payment_policy_ack",
    payment_id: paymentId,
    details: { acknowledged: true, policy_version: TRANSACTION_POLICY_VERSION, ...details },
  })
  if (ackError) throw ackError
}

async function createProviderOrder(order: any, paymentId: string, registrationId: string) {
  const baseBody = {
    amount: Number(order.amount),
    currency: "INR",
    receipt: order.receipt,
    notes: { payment_id: paymentId, registration_id: registrationId },
  }
  try {
    return await razorpayPost("orders", { ...baseBody, unique_receipt: true }, {
      idempotencyKey: `coupon_order_${order.receipt}`,
    })
  } catch (err) {
    // Some Razorpay accounts/API versions reject the optional unique_receipt
    // option. A 4xx validation error proves no order was created, so retry the
    // same local receipt without that optional field. The local receipt row,
    // provider idempotency header and receipt lookup remain the recovery path.
    if (err instanceof RazorpayClientError) {
      const text = `${err.message} ${err.code ?? ""}`.toLowerCase()
      if (text.includes("unique_receipt") || text.includes("unknown field") || text.includes("extra input")) {
        return await razorpayPost("orders", baseBody, { idempotencyKey: `coupon_order_${order.receipt}` })
      }
    }
    throw err
  }
}

async function lookupOrderByReceipt(receipt: string): Promise<any | null> {
  try {
    const result = await razorpayGet(`orders?receipt=${encodeURIComponent(receipt)}&count=10`)
    const items = Array.isArray(result?.items) ? result.items : []
    return items.find((item: any) => item?.receipt === receipt) ?? null
  } catch (err) {
    console.error(`Razorpay receipt lookup failed for ${receipt}:`, err)
    return null
  }
}

async function confirmPaidOrder(
  paymentId: string,
  orderId: string,
): Promise<{ state: "confirmed" | "refund_required" | "awaiting" | "error"; reason?: string }> {
  try {
    const order = await razorpayGet(`orders/${orderId}`)
    if (order.status !== "paid" || Number(order.amount_paid ?? 0) <= 0) {
      return { state: "awaiting" }
    }
    const payBody = await razorpayGet(`orders/${orderId}/payments`)
    const captured = payBody?.items?.find((p: any) => p.status === "captured")
    if (!captured) return { state: "awaiting" }

    const { data: confirmResult, error: confirmErr } = await supabase.rpc("confirm_payment_order", {
      p_payment_id: paymentId,
      p_razorpay_order_id: orderId,
      p_expected_amount: captured.amount,
      p_expected_currency: captured.currency || "INR",
      p_razorpay_payment_id: captured.id,
    })
    if (confirmErr) throw confirmErr
    if (confirmResult?.error) {
      console.error("confirm_payment_order error:", confirmResult)
      return { state: "error" }
    }
    if (confirmResult?.action === "refund_required") {
      return { state: "refund_required", reason: confirmResult.reason || "payment_not_fulfillable" }
    }
    return { state: "confirmed" }
  } catch (err) {
    console.error(`confirmPaidOrder failed for payment ${paymentId}:`, err)
    return { state: "error" }
  }
}

async function releaseUnusedCapacity(registrationId: string) {
  const { data: active } = await supabase
    .from("payment_orders")
    .select("id")
    .eq("registration_id", registrationId)
    .in("local_status", ["creating", "active", "provider_uncertain"])
    .gt("expires_at", new Date().toISOString())
    .limit(1)
    .maybeSingle()
  if (active) return
  const { error } = await supabase.rpc("release_ticket_capacity", { p_registration_id: registrationId })
  if (error) console.error("release_ticket_capacity failed:", error)
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  const json = (body: unknown, status = 200) => jsonBase(body, status, corsHeaders)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Please sign in to continue." }, 401)
    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return json({ error: "Your session has expired. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "create-payment")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    if (!(await hasConsentRecord(supabase, user.id))) {
      return json({ error: "Please accept the Privacy Policy and Terms of Service to continue." }, 403)
    }
    if (await isDeletionPending(supabase, user.id)) return deletionPendingResponse(req)

    const body = await req.json().catch(() => null)
    if (!body) return json({ error: "Invalid payment request." }, 400)
    const ack = checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)
    if (!ack.ok) return json({ error: ack.error }, 400)

    const eventId = typeof body.event_id === "string" ? body.event_id : ""
    const couponCode = typeof body.coupon_code === "string" ? body.coupon_code.trim() : ""
    if (!eventId) return json({ error: "Event is required to start payment." }, 400)

    const { data: event, error: eventErr } = await supabase
      .from("events")
      .select("id, price, status, deleted_at, capacity, booked_count, title, community_id, start_date, communities!inner(commission_percent)")
      .eq("id", eventId)
      .maybeSingle()
    if (eventErr) throw eventErr
    if (!event) return json({ error: "This event could not be found." }, 404)
    if (event.deleted_at) return json({ error: "This event is no longer available." }, 410)
    if (event.status === "cancelled" || event.status === "cancelling") return json({ error: "This event has been cancelled." }, 410)
    if (event.status === "completed") return json({ error: "This event has already ended." }, 410)
    if (event.status !== "published") return json({ error: "This event is not open for booking." }, 410)
    if (event.start_date && new Date(event.start_date).getTime() < Date.now()) return json({ error: "This event has already started." }, 410)
    if (Number(event.price) <= 0) return json({ error: "Free events do not use online payment or coupons." }, 400)

    const cfg = await getPricingConfig(supabase)
    let coupon = null
    if (couponCode) {
      if (!cfg.coupons_enabled) return json({ error: "Coupons are temporarily unavailable. Please try again later.", code: "coupons_disabled" }, 400)
      coupon = await resolveCouponForEvent(supabase, couponCode, eventId, event.community_id, { allowInactiveForReuse: true })
    }
    const communityRel = Array.isArray(event.communities) ? event.communities[0] : event.communities
    const snapshot = calculatePricing({
      baseTicket: Number(event.price),
      commissionPercent: communityRel?.commission_percent ?? 6,
      gstPercent: cfg.gst_percent,
      coupon,
    })
    const finalAmount = snapshot.amount
    const quote = presentQuote(snapshot)

    const { data: existing } = await supabase
      .from("registrations").select("id, status").eq("event_id", eventId).eq("user_id", user.id).maybeSingle()

    const existingPaymentSelect = "id, razorpay_order_id, razorpay_payment_id, status, refund_status, refund_claim_state, refund_amount_due, refund_reason, refund_attempt_count, platform_fee, created_at, attempt_count, amount, active_payment_order_id, refund_clawback_state, refund_wallet_debited_attempt, razorpay_refund_id, refunded_amount"
    const { data: existingPayment } = existing
      ? await supabase.from("payments").select(existingPaymentSelect).eq("registration_id", existing.id).maybeSingle()
      : { data: null }

    if (existingPayment) {
      let blockReason = paymentNonRequotableReason(existingPayment)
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
          await attemptRefund(supabase, existingPayment, owed, existingPayment.refund_reason ?? "registration_cancellation")
        } catch (retryErr) {
          console.error("On-demand refund retry failed:", retryErr)
        }
        const { data: refreshed } = await supabase.from("payments").select("id, status, refund_status, refund_claim_state").eq("id", existingPayment.id).maybeSingle()
        if (refreshed) blockReason = paymentNonRequotableReason(refreshed)
      }
      if (blockReason) {
        const message = blockReason === "already_paid"
          ? "You have already paid for this event."
          : "A refund for your previous booking is being processed. You can rebook once it completes."
        return json({ error: message, code: blockReason }, 409)
      }
    }

    if (coupon) {
      // A customer retrying the SAME live checkout must be allowed to reuse
      // its existing reservation even when that reservation fills their
      // per-user limit. prepare_payment_order still verifies full snapshot equality.
      let mayReuse = false
      if (existingPayment?.active_payment_order_id) {
        const { data: activeOrder } = await supabase
          .from("payment_orders")
          .select("coupon_id, local_status, expires_at")
          .eq("id", existingPayment.active_payment_order_id)
          .maybeSingle()
        mayReuse = Boolean(
          activeOrder &&
          ["creating", "active"].includes(activeOrder.local_status) &&
          new Date(activeOrder.expires_at).getTime() > Date.now() &&
          activeOrder.coupon_id === coupon.id
        )
      }
      if (!mayReuse) {
        if (coupon.status === "archived" || coupon.status === "paused" || (coupon.status && coupon.status !== "active")) {
          return json({ error: "This coupon is not currently active.", code: "coupon_inactive" }, 400)
        }
        const now = Date.now()
        if (coupon.valid_from && new Date(coupon.valid_from).getTime() > now) {
          return json({ error: "This coupon is not active yet.", code: "coupon_not_started" }, 400)
        }
        if (coupon.valid_until && new Date(coupon.valid_until).getTime() < now) {
          return json({ error: "This coupon has expired.", code: "coupon_expired" }, 400)
        }
        const { count: totalUsage, error: totalErr } = await supabase
          .from("coupon_redemptions").select("id", { count: "exact", head: true })
          .eq("coupon_id", coupon.id).in("status", ["reserved", "redeemed", "refunded"])
        if (totalErr) throw totalErr
        if (coupon.max_uses != null && (totalUsage ?? 0) >= coupon.max_uses) {
          return json({ error: "This coupon has reached its usage limit.", code: "coupon_exhausted" }, 400)
        }
        if (coupon.max_uses_per_user != null) {
          const { count: userUsage, error: userErr } = await supabase
            .from("coupon_redemptions").select("id", { count: "exact", head: true })
            .eq("coupon_id", coupon.id).eq("user_id", user.id).in("status", ["reserved", "redeemed", "refunded"])
          if (userErr) throw userErr
          if ((userUsage ?? 0) >= coupon.max_uses_per_user) {
            return json({ error: "You have already used this coupon the maximum number of times.", code: "coupon_user_limit" }, 400)
          }
        }
      }
    }

    // Reserve event capacity with the same expiry duration as coupon reservations.
    let holdResult: any = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, error } = await supabase.rpc("reserve_ticket_capacity", {
        p_event_id: eventId,
        p_user_id: user.id,
        p_hold_duration_seconds: cfg.checkout_hold_seconds,
      })
      if (error) {
        if ((error.message?.includes("lock timeout") || error.code === "55P03") && attempt < 2) {
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)))
          continue
        }
        throw error
      }
      holdResult = data
      break
    }
    if (!holdResult?.ok) {
      const errCode = holdResult?.error || "capacity_unavailable"
      const status = errCode === "event_not_found" ? 404 : ["event_deleted", "event_cancelled", "event_started", "event_unavailable"].includes(errCode) ? 410 : 409
      return json({ error: holdResult?.message || "All tickets are currently reserved in checkout. Please try again shortly.", code: errCode }, status)
    }
    const registrationId: string = holdResult.registration_id

    let paymentId = existingPayment?.id as string | undefined
    let attemptCount = Number(existingPayment?.attempt_count ?? 0) + 1
    try {
      // Re-quote reset/archive happens atomically inside prepare_payment_order
      // only after all coupon/order checks pass. The edge function never mutates
      // a previously refunded payment row before that validation.
      if (!paymentId) {
        const { data: createdPayment, error } = await supabase.from("payments").insert({
          registration_id: registrationId,
          amount: finalAmount,
          platform_fee: snapshot.platform_fee,
          platform_fee_gst: snapshot.platform_fee_gst,
          status: "pending",
          coupon_id: coupon?.id ?? null,
          coupon_code_snapshot: coupon?.code ?? null,
          coupon_funding_source: coupon?.funding_source ?? null,
          base_ticket_amount: snapshot.base_ticket_amount,
          discount_amount: snapshot.discount_amount,
          customer_ticket_amount: snapshot.customer_ticket_amount,
          platform_coupon_cost: snapshot.platform_coupon_cost,
          attempt_count: attemptCount,
        }).select("id").single()
        if (error) {
          if ((error as { code?: string }).code === "23505") {
            // Concurrent double-click created the payments row first. Reuse it
            // and let prepare_payment_order serialize/reuse the active order.
            const { data: raced } = await supabase
              .from("payments")
              .select("id")
              .eq("registration_id", registrationId)
              .maybeSingle()
            if (!raced?.id) throw error
            paymentId = raced.id
          } else {
            throw error
          }
        } else {
          paymentId = createdPayment.id
        }
      }

      if (!paymentId) throw new Error("Payment record could not be created.")

      await recordPaymentAcknowledgement(paymentId, {
        source: ack.source,
        event_id: eventId,
        registration_id: registrationId,
        attempt_count: attemptCount,
        coupon_code: coupon?.code ?? null,
      })

      const expiresAt = new Date(Date.now() + cfg.checkout_hold_seconds * 1000).toISOString()
      const receipt = receiptFor(paymentId, attemptCount * 1000 + Math.floor(Math.random() * 1000))
      const { data: prepared, error: prepareErr } = await supabase.rpc("prepare_payment_order", {
        p_payment_id: paymentId,
        p_registration_id: registrationId,
        p_user_id: user.id,
        p_event_id: eventId,
        p_community_id: event.community_id,
        p_coupon_id: coupon?.id ?? null,
        p_code: coupon?.code ?? null,
        p_discount_amount: snapshot.discount_amount,
        p_receipt: receipt,
        p_expires_at: expiresAt,
      })
      if (prepareErr) throw prepareErr
      if (prepared?.error) {
        await releaseUnusedCapacity(registrationId)
        const status = prepared.code === "already_paid" ? 409 : 400
        return json({ error: prepared.error, code: prepared.code || "checkout_failed" }, status)
      }

      let order = prepared.order
      // A recovered quote may already have a provider order.
      if (order.razorpay_order_id) {
        const paid = await confirmPaidOrder(paymentId, order.razorpay_order_id)
        if (paid.state === "confirmed") {
          return json({ exists: true, payment_status: "confirmed", registration_id: registrationId }, 200)
        }
        if (paid.state === "refund_required") {
          return json({
            error: "Payment was received, but this booking can no longer be fulfilled. A full refund will be processed.",
            code: "refund_required",
            registration_id: registrationId,
          }, 409)
        }
        if (paid.state === "awaiting") {
          return json({ ...quote, registration_id: registrationId, payment_order_id: order.id, razorpay_order_id: order.razorpay_order_id }, 200)
        }
        return json({ error: "We could not verify the existing payment order with Razorpay. Please wait a moment and try again.", code: "provider_unavailable" }, 503)
      }

      const orderExpired = new Date(order.expires_at).getTime() <= Date.now()
      if (orderExpired) {
        return json({ error: "This checkout session has expired. Please start checkout again to get the current price.", code: "checkout_expired" }, 409)
      }

      try {
        const created = await createProviderOrder(order, paymentId, registrationId)
        if (!created?.id) throw new Error("Razorpay returned an invalid order response.")

        const { data: attached, error: attachErr } = await supabase.rpc("attach_payment_order_id", {
          p_order_id: order.id,
          p_razorpay_order_id: created.id,
        })
        if (attachErr) throw attachErr
        if (attached?.error) throw new Error(attached.error)
        if (attached?.expired) {
          return json({ error: "This checkout session expired before the payment order was ready. Please start checkout again.", code: "checkout_expired" }, 409)
        }
        return json({
          ...quote,
          registration_id: registrationId,
          payment_order_id: order.id,
          razorpay_order_id: created.id,
        }, 200)
      } catch (providerErr: any) {
        if (providerErr instanceof RazorpayClientError) {
          // Duplicate receipt: recover the order created by the earlier request.
          const existingOrder = await lookupOrderByReceipt(order.receipt)
          if (existingOrder?.id) {
            const { data: attached } = await supabase.rpc("attach_payment_order_id", {
              p_order_id: order.id,
              p_razorpay_order_id: existingOrder.id,
            })
            if (attached?.order?.expires_at && new Date(attached.order.expires_at).getTime() <= Date.now()) {
              return json({ error: "This checkout session has expired. Please start checkout again.", code: "checkout_expired" }, 409)
            }
            return json({ ...quote, registration_id: registrationId, payment_order_id: order.id, razorpay_order_id: existingOrder.id }, 200)
          }
          await supabase.rpc("fail_payment_order", { p_order_id: order.id, p_reason: "provider_rejected" })
          return json({
            error: "The payment provider could not start this payment. No money was deducted. Please try again.",
            code: "provider_rejected",
          }, 400)
        }

        if (providerErr instanceof RazorpayTimeoutError || providerErr instanceof RazorpayUncertainOutcomeError || providerErr instanceof Error) {
          await supabase.rpc("mark_payment_order_uncertain", { p_order_id: order.id })
          const recovered = await lookupOrderByReceipt(order.receipt)
          if (recovered?.id) {
            await supabase.rpc("attach_payment_order_id", { p_order_id: order.id, p_razorpay_order_id: recovered.id })
            return json({ ...quote, registration_id: registrationId, payment_order_id: order.id, razorpay_order_id: recovered.id }, 200)
          }
          return json({
            error: "We could not confirm whether Razorpay received the payment request. Please wait a moment and try again. If you complete a payment, it will be verified automatically.",
            code: "payment_status_uncertain",
          }, 503)
        }
        throw providerErr
      }
    } catch (err) {
      console.error("create-payment inner failure:", err)
      await releaseUnusedCapacity(registrationId)
      return json({ error: "We could not start checkout right now. Your card has not been charged. Please try again." }, 500)
    }
  } catch (err) {
    if (err instanceof CouponValidationError) return json({ error: err.message, code: err.code }, err.status)
    console.error("create-payment failed:", err)
    return json({ error: "We could not start checkout right now. Please try again." }, 500)
  }
})

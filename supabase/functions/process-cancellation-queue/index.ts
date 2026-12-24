import { getCorsHeaders } from "../_shared/cors.ts"
import { optionalEnv, requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { attemptRefund, refundAmountForPayment } from "../_shared/refunds.ts"
import {
  razorpayGet,
  RazorpayClientError,
  RazorpayUncertainOutcomeError,
} from "../_shared/razorpay.ts"
import { calculateTaskBackoff, type RefundTask } from "../_shared/cancellation.ts"
import { safeEqual } from "../_shared/crypto.ts"
import { recordAlert } from "../_shared/alerts.ts"
import { recordWorkerRun, workerAuthorized } from "../_shared/http.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const RECONCILE_SECRET = optionalEnv("RECONCILE_SECRET")

const supabase = createClient(supabaseUrl, supabaseServiceKey)

// Cancel the ticket, or throw so the task's catch block retries / escalates.
// A `false` return is NOT an error: the row was already cancelled, attended,
// or missing, and retrying would never change that.
async function cancelTicket(task: RefundTask, context: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("cancel_registration_and_decrement", {
    p_registration_id: task.registration_id,
    p_deleted_at: new Date().toISOString(),
  })
  if (error) throw error
  if (data !== true) {
    console.warn(`[${context}] nothing to cancel for ticket ${task.registration_id}`)
  }
  return data === true
}


Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, x-worker-secret" })
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }

  try {
    // 1. Verify caller secret
    const authHeader = req.headers.get("Authorization")
    const isServiceAuth =
      authHeader !== null && safeEqual(authHeader, `Bearer ${supabaseServiceKey}`)
    // CANCELLATION_WORKER_SECRET lets this worker have its own secret; until it
    // is set the shared one keeps working.
    const secret = optionalEnv("CANCELLATION_WORKER_SECRET") ?? RECONCILE_SECRET

    if (!isServiceAuth && !(await workerAuthorized("process-cancellation-queue", req.headers.get("x-worker-secret"), secret))) {
      return new Response(JSON.stringify({ error: "Unauthorized worker request" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const workerId = `worker_${crypto.randomUUID().slice(0, 8)}`
    const startTime = Date.now()
    const MAX_EXECUTION_TIME_MS = 40_000 // 40 seconds max per invocation

    let totalProcessed = 0
    let totalCompleted = 0
    let totalFailed = 0
    let totalUncertain = 0

    // Bounded batch loop
    while (Date.now() - startTime < MAX_EXECUTION_TIME_MS) {
      // Claim up to 20 tasks
      const { data: tasks, error: claimErr } = await supabase.rpc("claim_refund_tasks", {
        p_batch_size: 20,
        p_worker_id: workerId,
        p_lease_seconds: 120,
      })

      if (claimErr) {
        throw new Error(`Claiming refund tasks failed: ${claimErr.message}`)
      }

      const batch = (tasks || []) as RefundTask[]
      if (batch.length === 0) {
        // No claimable tasks in queue
        break
      }

      for (const task of batch) {
        // Time budget check
        if (Date.now() - startTime >= MAX_EXECUTION_TIME_MS) {
          // Time expired; yield task back by setting lease_expires_at to now
          await supabase.from("refund_task_queue").update({
            lease_expires_at: new Date().toISOString(),
          }).eq("id", task.id)
          break
        }

        // Heartbeat renewal: extend lease by 60s right before provider call
        await supabase.from("refund_task_queue").update({
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        }).eq("id", task.id)

        totalProcessed++

        try {
          if (task.task_type === "cancel_only") {
            await cancelTicket(task, "cancel_only")

            await supabase.from("refund_task_queue").update({
              status: "completed",
              resolution_type: "cancel_only",
              error_message: null,
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)

            totalCompleted++
            continue
          }

          // task_type === 'refund'
          if (!task.payment_id) {
            throw new Error("Refund task is missing payment_id")
          }

          const { data: payment, error: pErr } = await supabase
            .from("payments")
            .select("id, amount, customer_ticket_amount, razorpay_payment_id, razorpay_order_id, razorpay_refund_id, registration_id, status, platform_fee, organizer_share, refund_claim_state, refund_status, refund_amount_due")
            .eq("id", task.payment_id)
            .single()

          if (pErr || !payment) {
            throw new Error(`Payment ${task.payment_id} not found`)
          }

          // Already refunded/in flight — but a FAILED attempt still owes the
          // customer, so it must fall through to the retry below.
          if (
            (payment.status === "refunded" || payment.refund_claim_state === "issued") &&
            payment.refund_status !== "failed"
          ) {
            await cancelTicket(task, "already_refunded")

            await supabase.from("refund_task_queue").update({
              status: "completed",
              resolution_type: "already_refunded",
              razorpay_refund_id: payment.razorpay_refund_id,
              error_message: "Payment already refunded",
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)

            totalCompleted++
            continue
          }

          // If payment is pending: check order capture status at Razorpay
          if (payment.status === "pending" && payment.razorpay_order_id) {
            let order: any
            try {
              order = await razorpayGet(`orders/${payment.razorpay_order_id}`)
            } catch {
              await supabase.from("refund_task_queue").update({
                status: "pending",
                next_attempt_at: new Date(Date.now() + 30_000).toISOString(),
                error_message: "Provider unavailable while checking unpaid order; retry scheduled",
                // Waiting is not a failed refund attempt.
                attempt_count: Math.max(0, task.attempt_count - 1),
                updated_at: new Date().toISOString(),
              }).eq("id", task.id)
              continue
            }
            if (order && order.status === "paid" && (order.amount_paid || 0) > 0) {
              const payBody = await razorpayGet(`orders/${payment.razorpay_order_id}/payments`).catch(() => null)
              const captured = payBody?.items?.find((p: any) => p.status === "captured")
              if (captured) {
                await supabase.from("payments").update({ razorpay_payment_id: captured.id }).eq("id", payment.id)
                const { data: confirmRes, error: confirmErr } = await supabase.rpc("confirm_payment_order", {
                  p_payment_id: payment.id,
                  p_razorpay_order_id: payment.razorpay_order_id,
                  p_expected_amount: captured.amount,
                  p_expected_currency: captured.currency || "INR",
                  p_razorpay_payment_id: captured.id,
                })
                if (confirmErr) throw confirmErr
                // A mismatched/invalid capture must never be silently confirmed.
                if (confirmRes?.error) throw new Error(confirmRes.error)
                if (confirmRes?.action === "confirmed") {
                  payment.status = "success"
                  payment.razorpay_payment_id = captured.id
                } else {
                  // Event is cancelled, so confirmation is refused and the
                  // full captured amount (including fee/GST) is refunded.
                  payment.status = "failed"
                  payment.razorpay_payment_id = captured.id
                  payment.refund_amount_due = Number(captured.amount ?? payment.amount)
                  payment.organizer_share = null
                }
              }
            } else {
              // Unpaid pending order: close the local order(s) and release
              // coupon + capacity reservations atomically.
              const { data: closed, error: closeErr } = await supabase.rpc("close_unpaid_payment_orders", {
                p_registration_id: payment.registration_id,
                p_reason: "event_cancelled",
              })
              if (closeErr) throw closeErr
              if (closed?.error) throw new Error(closed.error)

              await cancelTicket(task, "unpaid_pending")

              await supabase.from("refund_task_queue").update({
                status: "completed",
                resolution_type: "unpaid_closed",
                error_message: "Unpaid pending order closed on event cancellation",
                updated_at: new Date().toISOString(),
              }).eq("id", task.id)

              totalCompleted++
              continue
            }
          } else if (payment.status === "pending") {
            // No provider order exists for this attempt. Close local orders and
            // release coupon/capacity reservations.
            const { data: closed, error: closeErr } = await supabase.rpc("close_unpaid_payment_orders", {
              p_registration_id: payment.registration_id,
              p_reason: "event_cancelled",
            })
            if (closeErr) throw closeErr
            if (closed?.error) throw new Error(closed.error)
            await cancelTicket(task, "unpaid_pending")
            await supabase.from("refund_task_queue").update({
              status: "completed",
              resolution_type: "unpaid_closed",
              error_message: "Unpaid checkout closed on event cancellation",
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)
            totalCompleted++
            continue
          }

          // Issue refund via attemptRefund (ticket price only — fee kept for
          // a confirmed booking; full amount for a never-confirmed capture).
          // On a retry, reuse the persisted owed amount instead of re-deriving
          // it, so a fee-policy change can never alter an existing debt.
          const refundAmount = Number(payment.refund_amount_due ?? refundAmountForPayment(payment))
          const outcome = await attemptRefund(supabase, payment, refundAmount, "event_cancellation")

          if (outcome.status === "conflict") {
            // Concurrent claim lock active: backoff 30s
            await supabase.from("refund_task_queue").update({
              status: "pending",
              next_attempt_at: new Date(Date.now() + 30_000).toISOString(),
              error_message: "Concurrent claim conflict; backoff scheduled",
                // Waiting is not a failed refund attempt.
                attempt_count: Math.max(0, task.attempt_count - 1),
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)
            continue
          }

          // Successfully issued or recovered
          await cancelTicket(task, "refund_issued")

          const platformFee = Math.max(Number(payment.platform_fee ?? 0), 0)
          // A payment that never became a booking is refunded in full: no fee was kept.
          if (platformFee > 0 && refundAmount + platformFee <= Number(payment.amount)) {
            await supabase.from("payment_audit_log").insert({
              action: "platform_fee_kept",
              payment_id: payment.id,
              details: {
                fee_amount: platformFee,
                reason: "event_cancellation",
                job_id: task.job_id,
                task_id: task.id,
              },
            })
          }

          await supabase.from("refund_task_queue").update({
            status: "completed",
            resolution_type: "refunded",
            amount: refundAmount,
            razorpay_refund_id: outcome.refund_id,
            error_message: null,
            updated_at: new Date().toISOString(),
          }).eq("id", task.id)

          totalCompleted++

        } catch (err: any) {
          if (err instanceof RazorpayUncertainOutcomeError) {
            // UNCERTAINTY PROTOCOL:
            // Outcome is uncertain. Never blindly retry. Place task in 'uncertain' with 2m quiet period.
            totalUncertain++
            const isExhausted = task.attempt_count >= task.max_attempts
            const newStatus = isExhausted ? "manual_review" : "uncertain"

            await supabase.from("refund_task_queue").update({
              status: newStatus,
              next_attempt_at: new Date(Date.now() + 120_000).toISOString(),
              error_message: `Uncertain outcome: ${err.message}`,
              error_details: { code: err.status, isExhausted },
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)

            if (isExhausted) {
              await supabase.from("payment_audit_log").insert({
                action: "refund_task_manual_review_required",
                payment_id: task.payment_id,
                details: {
                  task_id: task.id,
                  job_id: task.job_id,
                  reason: "Uncertainty attempts exhausted",
                  error: err.message,
                },
              })
            }

          } else if (err instanceof RazorpayClientError) {
            // Permanent client 4xx rejection: do NOT retry
            totalFailed++
            await supabase.from("refund_task_queue").update({
              status: "manual_review",
              error_message: `Provider rejected: ${err.message}`,
              error_details: { code: err.status, provider_code: err.code },
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)

            await supabase.from("payment_audit_log").insert({
              action: "refund_task_manual_review_required",
              payment_id: task.payment_id,
              details: {
                task_id: task.id,
                job_id: task.job_id,
                reason: "Provider client rejection",
                error: err.message,
              },
            })

          } else {
            // Generic transient error: schedule retry with exponential backoff
            totalFailed++
            const isExhausted = task.attempt_count >= task.max_attempts
            const newStatus = isExhausted ? "manual_review" : "failed"
            const backoffMs = calculateTaskBackoff(task.attempt_count)

            await supabase.from("refund_task_queue").update({
              status: newStatus,
              next_attempt_at: new Date(Date.now() + backoffMs).toISOString(),
              error_message: `Transient failure: ${err.message}`,
              updated_at: new Date().toISOString(),
            }).eq("id", task.id)

            if (isExhausted) {
              await supabase.from("payment_audit_log").insert({
                action: "refund_task_manual_review_required",
                payment_id: task.payment_id,
                details: {
                  task_id: task.id,
                  job_id: task.job_id,
                  reason: "Max retries exhausted",
                  error: err.message,
                },
              })
            }
          }
        }
      }
    }

    // Every unfinished job is advanced on every run, not only the ones touched
    // now, so one missed step can never leave an event stuck in "cancelling".
    const { data: progress, error: progressErr } = await supabase.rpc("advance_cancellation_jobs")
    if (progressErr) throw new Error(`Advancing cancellations failed: ${progressErr.message}`)
    if (progress.failed.length > 0) {
      await recordAlert(supabase, {
        severity: "critical",
        category: "ops",
        title: "Event cancellation progress failed",
        details: { failed: progress.failed },
      })
    }
    await recordWorkerRun("process-cancellation-queue")

    return new Response(JSON.stringify({
      success: true,
      worker_id: workerId,
      processed: totalProcessed,
      completed: totalCompleted,
      failed: totalFailed,
      uncertain: totalUncertain,
    }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })

  } catch (err: any) {
    console.error("Cancellation queue worker error:", err)
    await recordWorkerRun("process-cancellation-queue", err)
    return new Response(JSON.stringify({ error: "Worker failure" }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }
})


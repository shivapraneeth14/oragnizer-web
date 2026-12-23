// P4: cancel/checkout race invariants.
//   deno test --allow-env supabase/tests/cancel_checkout_interleavings.test.ts
//
// The handlers bind Deno.serve at import time, so their internal ORDER cannot
// be unit-executed. These are tripwires that pin the exact ordering/guards
// against regression; the behavioural half (atomic conditional restore,
// clear-once re-quote) is tested in refund_webhook_requote_guard.test.ts and
// the SQL guard is pinned against the shipped migration here.

import { assert, assertEquals } from "jsr:@std/assert"

const read = (p: string) => Deno.readTextFile(new URL(p, import.meta.url))

Deno.test("cancel-registration cancels BEFORE it tries to refund", async () => {
  const src = await read("../functions/cancel-registration/index.ts")
  const cancelAt = src.indexOf('await supabase.rpc("cancel_registration_and_decrement"')
  const refundAt = src.indexOf("await attemptRefund(")
  assert(cancelAt >= 0, "cancel RPC present")
  assert(refundAt >= 0, "refund attempt present")
  assert(
    cancelAt < refundAt,
    "registration must be cancelled first: a refund failure cannot leave a live confirmed booking on refunded money",
  )
  assert(
    src.includes("reconcile will retry"),
    "refund failure after cancel must be audited for reconcile",
  )
})

// The re-quote is one transaction in prepare_payment_order; create-payment no
// longer mutates the row itself.
async function prepareBody() {
  const sql = await read("../migrations/202612230040_checkout_expiry_lifecycle.sql")
  const at = sql.indexOf("CREATE OR REPLACE FUNCTION public.prepare_payment_order")
  return sql.slice(at, sql.indexOf("$function$\n;", at))
}

Deno.test("checkout never reuses a row before the paid/refunding gate", async () => {
  const src = await read("../functions/create-payment/index.ts")
  const gateAt = src.indexOf("paymentNonRequotableReason(")
  const reserveAt = src.indexOf('rpc("reserve_ticket_capacity"')
  assert(gateAt >= 0 && gateAt < reserveAt)
  const body = await prepareBody()
  const refundGate = body.indexOf("'refund_in_progress'")
  const reuse = body.indexOf("status = 'pending'")
  assert(refundGate >= 0 && refundGate < reuse)
})

Deno.test("re-quote archives and clears stale refund fields in the same transaction", async () => {
  const body = await prepareBody()
  const archiveAt = body.indexOf("'payment_reused_after_refund'")
  const clearAt = body.indexOf("refund_amount_due = NULL")
  assert(archiveAt >= 0 && archiveAt < clearAt)
  assert(body.includes("razorpay_payment_id = NULL"))
})

Deno.test("confirm_payment refuses to resurrect a cancelled registration (SQL guard shipped)", async () => {
  const sql = await read("../migrations/202610220005_confirm_payment_no_resurrect_cancelled.sql")
  assert(sql.includes("'cancelled'"), "reads cancelled status")
  assert(sql.includes("'refund_required'"), "flips to refund_required instead of confirmed")
  assert(sql.includes("'registration_cancelled'"), "persists the auto-refund reason")
  assert(sql.includes("refund_required"), "guard present in confirm_payment")
})

Deno.test("refund policy integrity migration persists due/reason once and archives history", async () => {
  const sql = await read("../migrations/202610220004_refund_policy_integrity.sql")
  assert(sql.includes("refund_amount_due"), "owed amount column")
  assert(sql.includes("refund_reason"), "cancellation type column")
  assert(/COALESCE\s*\(\s*refund_reason/.test(sql), "reason persisted once via COALESCE")
  assert(/COALESCE\s*\(\s*refund_amount_due/.test(sql), "owed amount persisted once via COALESCE")
  assert(sql.includes("payment_refund_history"), "refund archive table")
  assert(sql.includes("INSERT INTO public.payment_refund_history"), "settled refunds archived")
  assertEquals(
    /REVOKE[\s\S]*claim_payment_refund[\s\S]*FROM[^;]*PUBLIC/i.test(sql) ||
      /REVOKE[^;]*claim_payment_refund[^;]*FROM[^;]*PUBLIC/i.test(sql),
    true,
    "refund claim is not callable by anon/authenticated",
  )
})

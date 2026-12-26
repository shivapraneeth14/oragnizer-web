// Regression checks for CHIGZO-L-04: audit dedupe, unpaid closure counter,
// and stale reconcile copy fixes.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/cancellation_audit_accounting.test.ts

import { assert } from "jsr:@std/assert"

const migration = await Deno.readTextFile(
  new URL("../migrations/202612230016_cancellation_outcome_accounting.sql", import.meta.url),
)
const queue = await Deno.readTextFile(
  new URL("../functions/process-cancellation-queue/index.ts", import.meta.url),
)
const webhook = await Deno.readTextFile(
  new URL("../functions/verify-payment-webhook/index.ts", import.meta.url),
)
const pending = await Deno.readTextFile(
  new URL("../functions/_shared/reconcile-pending.ts", import.meta.url),
)
const reconcile = await Deno.readTextFile(
  new URL("../functions/reconcile-payments/index.ts", import.meta.url),
)

Deno.test("refund task outcomes are explicit and backfilled", () => {
  assert(migration.includes("ADD COLUMN IF NOT EXISTS resolution_type TEXT"))
  assert(migration.includes("chk_refund_task_resolution_type"))
  for (const value of ["refunded", "already_refunded", "unpaid_closed", "cancel_only"]) {
    assert(migration.includes(`'${value}'`))
  }
  assert(migration.includes("UPDATE public.refund_task_queue"))
})

Deno.test("unpaid closures are separated from refunds_succeeded", () => {
  assert(migration.includes("ADD COLUMN IF NOT EXISTS refunds_closed_unpaid"))
  assert(migration.includes("resolution_type IN ('refunded', 'already_refunded')"))
  assert(migration.includes("resolution_type = 'unpaid_closed'"))
  assert(migration.includes("refunds_closed_unpaid = v_closed_unpaid_count"))
  assert(migration.includes("'closed_unpaid', v_closed_unpaid_count"))
})

Deno.test("process cancellation worker records resolution_type for every completed branch", () => {
  for (const value of ["cancel_only", "already_refunded", "unpaid_closed", "refunded"]) {
    assert(queue.includes(`resolution_type: "${value}"`), `missing resolution_type ${value}`)
  }
})

Deno.test("duplicate refund sync audit rows are suppressed", () => {
  assert(webhook.includes('.eq("action", "refund_status_synced")'))
  assert(webhook.includes(".contains(\"details\", { razorpay_refund_id: entity.id, refund_status: refundStatus })"))
  assert(webhook.includes("if (!existingSyncAudit) {"))
})

Deno.test("reconcile alerts use the 10-minute give-up window copy", () => {
  assert(pending.includes("PENDING_GIVE_UP_AFTER_MS / 60000"))
  assert(reconcile.includes("PENDING_GIVE_UP_AFTER_MS / 60000"))
  assert(!pending.includes("Pending >2h"))
  assert(!reconcile.includes("Pending >2h"))
})

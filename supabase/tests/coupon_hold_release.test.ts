// supabase/tests/coupon_hold_release.test.ts
// Verifies the unified coupon reservation + capacity lifecycle:
// 1. Checkout uses payment_orders + prepare_payment_order (atomic reservation).
// 2. The legacy mutable coupon counter RPCs are no longer used.
// 3. Capacity release is guarded against newer active orders.
// 4. Order failures/expiry release reservations through the central state machine.

import { assert } from "jsr:@std/assert"

const functionsDir = new URL("../functions/create-payment/", import.meta.url)
const reconcileDir = new URL("../functions/reconcile-payments/", import.meta.url)
const foundationMigration = new URL(
  "../migrations/20261221071416_unified_coupons_payment_foundation.sql",
  import.meta.url,
)

Deno.test("checkout reserves through the unified payment-order transaction", async () => {
  const ts = await Deno.readTextFile(new URL("index.ts", functionsDir))
  assert(ts.includes('rpc("prepare_payment_order"'))
  assert(ts.includes('rpc("attach_payment_order_id"'))
  assert(ts.includes('rpc("mark_payment_order_uncertain"'))
  assert(ts.includes('rpc("fail_payment_order"'))
  assert(!ts.includes('rpc("claim_coupon"'))
  assert(!ts.includes('rpc("release_coupon"'))
})

Deno.test("capacity release does not wipe a newer active payment order", async () => {
  const ts = await Deno.readTextFile(new URL("index.ts", functionsDir))
  assert(ts.includes('rpc("abandon_unstarted_checkout"'))
  assert(!ts.includes('rpc("release_ticket_capacity"'), "the unlocked release must not come back")
  const sql = await Deno.readTextFile(new URL("../migrations/202612230040_checkout_expiry_lifecycle.sql", import.meta.url))
  const at = sql.indexOf("FUNCTION public.abandon_unstarted_checkout")
  const body = sql.slice(at, sql.indexOf("END $$;", at))
  assert(body.includes("_lock_checkout"))
  assert(body.includes("local_status IN ('creating', 'active', 'provider_uncertain')"))
})

Deno.test("reconcile expires local reservations and recovers uncertain orders", async () => {
  const ts = await Deno.readTextFile(new URL("index.ts", reconcileDir))
  assert(ts.includes('rpc("expire_checkout_reservations"'))
  assert(ts.includes('provider_status.eq.uncertain,and(provider_status.eq.unknown,razorpay_order_id.is.null'))
  assert(ts.includes("orders?receipt="))
  assert(ts.includes('p_reason: "recovery_not_found"'))
})

Deno.test("expiry releases coupon redemption + registration hold atomically", async () => {
  const sql = await Deno.readTextFile(foundationMigration)
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.expire_checkout_reservations"))
  assert(sql.includes("SET local_status = 'expired'"))
  assert(sql.includes("SET status = 'released'"))
  assert(sql.includes("SET status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END"))
  assert(sql.includes("DROP FUNCTION IF EXISTS public.claim_coupon(UUID)"))
  assert(sql.includes("DROP FUNCTION IF EXISTS public.release_coupon(UUID)"))
})

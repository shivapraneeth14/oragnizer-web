import { assert } from "jsr:@std/assert"
const sql = await Deno.readTextFile(
  new URL("../migrations/202612230018_coupon_hold_edge_paths.sql", import.meta.url),
)
Deno.test("expired payment order attachment releases reserved coupon redemption", () => {
  const block = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.attach_payment_order_id"), sql.indexOf("CREATE OR REPLACE FUNCTION public.confirm_payment_order"))
  assert(block.includes("local_status = 'expired'"))
  assert(block.includes("UPDATE public.coupon_redemptions"))
  assert(block.includes("WHERE payment_order_id = p_order_id"))
  assert(block.includes("AND status = 'reserved'"))
})
Deno.test("capacity race in confirm_payment_order releases reserved coupon redemption", () => {
  const block = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.confirm_payment_order"), sql.indexOf("CREATE OR REPLACE FUNCTION public.prepare_payment_order"))
  assert(block.includes("late_capture_capacity_full"))
  assert(block.includes("UPDATE public.coupon_redemptions"))
  assert(block.includes("payment_order_id = v_order.id"))
  assert(block.includes("released_at = COALESCE(released_at, now())"))
})
Deno.test("prepare_payment_order verifies database ownership mapping", () => {
  const block = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.prepare_payment_order"))
  assert(block.includes("v_reg.user_id IS DISTINCT FROM p_user_id"))
  assert(block.includes("v_reg.event_id IS DISTINCT FROM p_event_id"))
  assert(block.includes("v_reg_event.community_id IS DISTINCT FROM p_community_id"))
  assert(block.includes("'code', 'ownership_mismatch'"))
})

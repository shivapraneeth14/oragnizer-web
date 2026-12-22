import { assert } from "jsr:@std/assert"
const sql = await Deno.readTextFile(
  new URL("../migrations/202612230017_capture_based_reconciliation.sql", import.meta.url),
)
Deno.test("reconciliation uses cumulative per-sale/capture refund checks", () => {
  assert(!sql.includes("REFUND_EXCEEDING_PAYMENT"))
  assert(!sql.includes("REFUND_EXCEEDING_SOURCE"))
  assert(sql.includes("REFUND_EXCEEDING_CAPTURE"))
  assert(sql.includes("COALESCE(prh.sale_id::text, prh.payment_order_id::text, prh.payment_id::text)"))
  assert(sql.includes("capture_refund_total > source_amount"))
})
Deno.test("reconciliation reports immutable per-capture totals", () => {
  assert(sql.includes("'sale_reconciliation'"))
  assert(sql.includes("FROM public.payment_sales s"))
  assert(sql.includes("'total_refunded'"))
  assert(sql.includes("'razorpay_payment_id', s.razorpay_payment_id"))
})
Deno.test("reconciliation auth grants preserved", () => {
  assert(sql.includes("REVOKE ALL ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) FROM PUBLIC, anon, authenticated;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) TO service_role;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation(uuid, integer) TO authenticated, service_role;"))
})

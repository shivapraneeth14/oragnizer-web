// The refund webhook must finish its work before it says it has seen a delivery,
// and must quote the exact amount.
import { assert, assertEquals } from "jsr:@std/assert"
import { rupees } from "../functions/_shared/fees.ts"

const src = await Deno.readTextFile(new URL("../functions/verify-payment-webhook/index.ts", import.meta.url))

Deno.test("customers are told the exact refund, never a rounded one", async () => {
  assertEquals([42415, 35000, 31800, 1, 10600000].map(rupees), ["₹424.15", "₹350", "₹318", "₹0.01", "₹1,06,000"])
  for (const f of ["verify-payment-webhook", "reconcile-payments", "admin-retry-refund"]) {
    const s = await Deno.readTextFile(new URL(`../functions/${f}/index.ts`, import.meta.url))
    assert(!/\/ 100\)\.toFixed\(0\)/.test(s), `${f} rounds money to whole rupees`)
  }
})

Deno.test("a refund delivery is recorded only after it has been applied", () => {
  const branch = src.slice(src.indexOf("if (isRefundSync) {"), src.indexOf("const payment = eventEntity"))
  assert(branch.indexOf("await syncRefundState(") < branch.indexOf('rpc("try_process_webhook"'))
  assert(!/\[refund-webhook\] (failed|settle)/.test(src), "errors must reach reportRefundSyncError, not only a log")
})

Deno.test("only a customer's own cancellation invites them to rebook", () => {
  const line = src.slice(src.indexOf("const cancelledRefund"), src.indexOf("const cancelledRefund") + 120)
  assert(line.includes("registration_cancellation") && !line.includes("event_cancellation"))
})

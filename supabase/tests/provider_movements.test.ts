// LED 14, REC 1, REF 17: reading Razorpay, verifying a returned refund, comparing every payment.
import { assertEquals, assertRejects } from "jsr:@std/assert"

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:1"); Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "x")
Deno.env.set("APP_ENV", "test"); Deno.env.set("RAZORPAY_KEY_ID", "rzp_test_x"); Deno.env.set("RAZORPAY_KEY_SECRET", "x")
const { recordProviderRefund, resendReturnedRefunds } = await import("../functions/_shared/provider-refunds.ts")
const { comparePayments } = await import("../functions/_shared/provider-comparison.ts")
const { refundExtraCapture } = await import("../functions/_shared/extra-capture-refund.ts")
const { platformFeeForTicket } = await import("../functions/_shared/fees.ts")

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })
function razorpay(answer: (path: string, body: any) => unknown) {
  const seen: { path: string; body: any; key: string | null }[] = []
  globalThis.fetch = (async (u: string, init?: RequestInit) => {
    const path = String(u).split("/v1/")[1], body = init?.body ? JSON.parse(String(init.body)) : null
    const h = new Headers(init?.headers)
    seen.push({ path, body, key: h.get("x-refund-idempotency") ?? h.get("x-razorpay-idempotency") ?? h.get("idempotency-key") ?? [...h].find(([k]) => k.includes("idempotency"))?.[1] ?? null })
    const a = answer(path, body); return a === undefined ? json({ error: { description: "not found" } }, 400) : json(a)
  }) as typeof fetch
  return seen
}
const db = (answer: (name: string, args: any, n: number) => unknown) => {
  const calls: { name: string; args: any }[] = [], alerts: any[] = []
  const chain: any = new Proxy({}, { get: (_t, k) => k === "then" ? (ok: any) => ok({ data: [], error: null }) : k === "maybeSingle" ? () => Promise.resolve({ data: null, error: null }) : k === "insert" ? (v: any) => (alerts.push(v), chain) : () => chain })
  return { calls, alerts, from: () => chain, rpc: (name: string, args: any) => {
    calls.push({ name, args }); return Promise.resolve({ data: answer(name, args, calls.filter((c) => c.name === name).length) ?? null, error: null })
  } } as any
}
const refund = { id: "rfnd_1", payment_id: "pay_1", amount: 5000, status: "processed" }
const saved = (d: any) => d.calls.filter((c: any) => c.name === "record_provider_refund").map((c: any) => [c.args.p_refund_id, c.args.p_status, c.args.p_verified])

Deno.test("a failed notice for a completed refund is believed only when Razorpay still says so", async () => {
  for (const [now, expected] of [["failed", [["rfnd_1", "failed", false], ["rfnd_1", "failed", true]]], ["processed", [["rfnd_1", "failed", false]]]] as const) {
    razorpay((p) => p === "refunds/rfnd_1" ? { ...refund, status: now } : undefined)
    const d = db((_n, a) => a.p_verified ? { ok: true, returned: true } : { ok: true, needs_verification: true })
    await recordProviderRefund(d, { ...refund, status: "failed" }); assertEquals(saved(d), expected as unknown)
  }
})
Deno.test("Razorpay cannot be asked: nothing is reopened, and the caller hears about it", async () => {
  razorpay(() => undefined); const d = db(() => ({ ok: true, needs_verification: true }))
  await assertRejects(() => recordProviderRefund(d, { ...refund, status: "failed" })); assertEquals(saved(d).length, 1)
})
Deno.test("a returned refund of an earlier booking is sent once, never while another is on its way", async () => {
  for (const [items, sent] of [[[{ ...refund, status: "failed" }], 1], [[{ ...refund, status: "failed" }, { ...refund, id: "rfnd_2", status: "pending" }], 0]] as const) {
    const seen = razorpay((p, b) => p.endsWith("/refunds") ? { items } : { id: "rfnd_new", amount: b.amount, status: "processed" })
    const d = db((n) => n === "list_returned_refunds_owed" ? [{ razorpay_payment_id: "pay_1", owed: 5000, attempt: 1 }] : { ok: true })
    assertEquals(await resendReturnedRefunds(d), sent)
    const posts = seen.filter((s) => s.body); assertEquals(posts.map((p) => [p.path, p.body.amount]), sent ? [["payments/pay_1/refund", 5000]] : [])
    if (sent) assertEquals(saved(d).at(-1), ["rfnd_new", "processed", false])
  }
  // Already sent by someone else in the meantime: the second look finds nothing owed.
  const seen = razorpay(() => ({ items: [{ ...refund, id: "rfnd_other" }] }))
  const d = db((n, _a, i) => n === "list_returned_refunds_owed" ? (i === 1 ? [{ razorpay_payment_id: "pay_1", owed: 5000, attempt: 1 }] : []) : { ok: true })
  assertEquals(await resendReturnedRefunds(d), 0); assertEquals(seen.filter((s) => s.body), [])
})
Deno.test("the extra-payment refund uses a new request identity after one came back", async () => {
  for (const [returned, end] of [[0, false], [1, true]] as const) {
    const seen = razorpay((p, b) => p.endsWith("/refunds") ? { items: returned ? [{ ...refund, status: "failed" }] : [] } : { id: "rfnd_n", amount: b.amount, status: "processed" })
    const d = db((n) => n === "claim_capture_refund" ? { ok: true, obligation_id: "a-b", razorpay_payment_id: "pay_1", refund_amount: 5000, returned } : { ok: true })
    await refundExtraCapture(d, { paymentId: "p", paymentOrderId: "o", razorpayPaymentId: "pay_1", amount: 5000, reason: "duplicate_capture" })
    assertEquals(seen.find((s) => s.body)!.key?.endsWith("_r1"), end)
  }
})
Deno.test("comparison: reads refunds of a payment that differs, alerts only on what stays unexplained", async () => {
  for (const [status, finals] of [["processed", 1], ["pending", 0]] as const) {
    const seen = razorpay((p) => p.startsWith("payments?") ? { items: [{ id: "pay_1", order_id: "o", amount: 106000, amount_refunded: 5000, status: "captured" }, { id: "pay_f", amount: 1, status: "failed" }] }
      : p === "payments/pay_1/refunds" ? { items: [{ ...refund, status }] } : p === "payments/pay_old" ? { id: "pay_old", amount: 9, status: "refunded", amount_refunded: 9 }
      : p === "payments/pay_1" ? { id: "pay_1", amount: 106000, amount_refunded: 5000, status: "captured" } : undefined)
    const d = db((n, a) => n === "list_payments_to_compare" ? [{ razorpay_payment_id: "pay_old" }, { razorpay_payment_id: "pay_gone" }]
      : n === "compare_provider_payments" ? { compared: a.p_items.length, different: a.p_final ? [] : [{ id: "pay_1" }] } : { ok: true })
    assertEquals(await comparePayments(d, 1_800_000_000_000), { compared: 2, different: 0 })
    const c = d.calls.filter((x: any) => x.name === "compare_provider_payments")
    assertEquals(c[0].args.p_items.map((i: any) => i.id), ["pay_1", "pay_old"]); assertEquals(c.filter((x: any) => x.args.p_final).length, finals)
    assertEquals(saved(d), [["rfnd_1", status, false]]); assertEquals(seen.some((s) => s.body), false, "the comparison never sends money")
  }
})
Deno.test("the fee is exact half-up at every rate with two decimals", () => {
  assertEquals(platformFeeForTicket(2500, 5.06).net, 127) // 126.5; plain decimals gave 126
  for (let rate = 1; rate <= 3000; rate += 7) for (const base of [1, 99, 2500, 9999, 12345, 1000000000]) {
    assertEquals(platformFeeForTicket(base, rate / 100).net, Number((BigInt(base) * BigInt(rate) + 5000n) / 10000n))
  }
})

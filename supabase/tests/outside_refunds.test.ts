// LED-3, REF-12, REF-16: refunds made at Razorpay outside this system.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert"

Deno.env.set("SUPABASE_URL", "http://127.0.0.1:1"); Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "x")
Deno.env.set("APP_ENV", "test"); Deno.env.set("RAZORPAY_KEY_ID", "rzp_test_x"); Deno.env.set("RAZORPAY_KEY_SECRET", "x")
const { attemptRefund } = await import("../functions/_shared/refunds.ts")
const { reportUnexpectedRefund } = await import("../functions/_shared/unexpected-refunds.ts")

type Refund = { id: string; amount: number; status: string }
function provider(existing: Refund[], captured = 68900, fail = "") {
  const posts: number[] = []
  globalThis.fetch = (async (_u: string, init?: RequestInit) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } })
    if ((init?.method ?? "GET") === "GET") return fail === "lookup" ? json({ error: { description: "down" } }, 400) : json({ items: existing })
    const amount = JSON.parse(String(init!.body)).amount
    const used = existing.filter((r) => r.status !== "failed").reduce((n, r) => n + r.amount, 0)
    if (fail === "post" || amount > captured - used) return json({ error: { code: "BAD_REQUEST_ERROR", description: "too much" } }, 400)
    posts.push(amount); const r = { id: `rfnd_new${posts.length}`, amount, status: "processed" }; existing.push(r); return json(r)
  }) as typeof fetch
  return posts
}
// Records what the code writes; reads answer from `rows`.
function db(rows: Record<string, unknown[]> = {}) {
  const calls: { name: string; args: any }[] = [], alerts: any[] = [], updates: any[] = []
  const table = (name: string) => {
    let hit = rows[name] ?? []
    const c: any = new Proxy({}, { get: (_t, k) => {
      if (k === "then") return (ok: any) => ok({ data: hit, error: null })
      if (k === "maybeSingle") return () => Promise.resolve({ data: hit[0] ?? null, error: null })
      if (k === "insert") return (v: any) => { if (name === "admin_alerts") alerts.push(v); return c }
      if (k === "update") return (v: any) => { updates.push({ name, v }); return c }
      if (k === "eq") return (col: string, val: any) => { if (col === "razorpay_refund_id") hit = hit.filter((r: any) => r[col] === val); return c }
      return () => c
    } })
    return c
  }
  return { calls, alerts, updates, from: table, rpc: (name: string, args: any) => {
    calls.push({ name, args })
    return Promise.resolve({ data: name === "claim_payment_refund" ? { ok: true, attempt: 1 } : { ok: true }, error: null })
  } } as any
}
const pay = { id: "p1", razorpay_payment_id: "pay_1" }
const noted = (d: any) => d.calls.filter((c: any) => c.name === "record_provider_refund").map((c: any) => [c.args.p_refund_id, c.args.p_amount, c.args.p_status])
const done = (d: any) => d.calls.filter((c: any) => c.name === "complete_payment_refund").map((c: any) => [c.args.p_success, c.args.p_amount])

Deno.test("nothing sent yet: the full amount is sent once", async () => {
  const posts = provider([]); const d = db()
  assertEquals((await attemptRefund(d, pay, 65000, "x")).amount, 65000)
  assertEquals(posts, [65000]); assertEquals(done(d), [[true, 65000]])
})
Deno.test("already refunded in full at Razorpay: recorded, nothing sent", async () => {
  const posts = provider([{ id: "rfnd_out", amount: 65000, status: "processed" }]); const d = db()
  const r = await attemptRefund(d, pay, 65000, "x")
  assertEquals([r.recovered, r.refund_id], [true, "rfnd_out"]); assertEquals(posts, []); assertEquals(d.alerts.length, 0)
})
Deno.test("part refunded outside: only the rest is sent, never treated as complete", async () => {
  const posts = provider([{ id: "rfnd_a", amount: 10000, status: "processed" }, { id: "rfnd_dead", amount: 9000, status: "failed" }]); const d = db()
  await attemptRefund(d, pay, 65000, "x"); assertEquals(posts, [55000]); assertEquals(done(d), [[true, 55000]])
  assertEquals(noted(d), [["rfnd_a", 10000, "processed"]]) // under its own id, before the rest is sent
})
Deno.test("part refunded and the rest is refused: the debt stays open", async () => {
  provider([{ id: "rfnd_a", amount: 10000, status: "processed" }], 68900, "post"); const d = db()
  await assertRejects(() => attemptRefund(d, pay, 65000, "x")); assertEquals(done(d), [[false, undefined]])
})
Deno.test("more than owed was refunded: recorded, and an admin is told the exact excess", async () => {
  const posts = provider([{ id: "rfnd_big", amount: 68900, status: "processed" }]); const d = db()
  await attemptRefund(d, pay, 65000, "x"); assertEquals(posts, [])
  assertEquals([d.alerts[0].severity, d.alerts[0].details.excess], ["critical", 3900])
})
Deno.test("Razorpay cannot be asked: nothing is sent", async () => {
  const posts = provider([], 68900, "lookup"); const d = db()
  await assertRejects(() => attemptRefund(d, pay, 65000, "x")); assertEquals(posts, []); assertEquals(done(d), [[false, undefined]])
})

const sale = { payment_id: "p1", registration_id: "r1", event_id: "e1", community_id: "c1", customer_ticket_amount: 65000, events: { title: "Walk" } }
const out = { id: "rfnd_out", payment_id: "pay_1", amount: 65000, status: "processed" }
Deno.test("an outside refund raises one critical alert with a way to record it", async () => {
  const d = db({ payment_sales: [sale], payments: [{ status: "success", razorpay_payment_id: "pay_1" }] })
  assertEquals(await reportUnexpectedRefund(d, out), true)
  assertEquals([d.alerts[0].severity, d.alerts[0].details.action, d.alerts[0].details.dedupe_key], ["critical", "record_refund", "rfnd_out"])
})
Deno.test("our own, failed, foreign and already reported refunds raise nothing", async () => {
  const live = { payment_sales: [sale], payments: [{ status: "success", razorpay_payment_id: "pay_1" }] }
  assert(!await reportUnexpectedRefund(db({ ...live, payment_refund_history: [{ id: 1, razorpay_refund_id: "rfnd_out" }] }), out))
  assert(!await reportUnexpectedRefund(db(live), { ...out, status: "failed" }))
  assert(!await reportUnexpectedRefund(db({}), out))
  assert(!await reportUnexpectedRefund(db({ ...live, admin_alerts: [{ id: 1 }] }), out))
})
Deno.test("the whole sum made of two refunds: both recorded under their own id, nothing sent", async () => {
  const posts = provider([{ id: "rfnd_a", amount: 10000, status: "processed" }, { id: "rfnd_b", amount: 55000, status: "pending" }]); const d = db()
  const r = await attemptRefund(d, pay, 65000, "x"); assertEquals(posts, [])
  assertEquals(noted(d), [["rfnd_a", 10000, "processed"], ["rfnd_b", 55000, "pending"]])
  assertEquals([r.refund_id, r.refund_status], ["rfnd_b", "pending"]) // not complete before the last part arrives
})

Deno.test("adopting a refund closes its alert, and only after the adoption was saved", async () => {
  const src = await Deno.readTextFile(new URL("../functions/admin-adopt-refund/index.ts", import.meta.url))
  const at = (s: string) => src.indexOf(s)
  assert(at('rpc("admin_adopt_provider_refund"') > 0 && at("if (adoptRes?.error)") > at('rpc("admin_adopt_provider_refund"'))
  assert(at("await closeUnexpectedRefundAlert(supabase, cleanRefundId)") > at("if (adoptRes?.error)"))

  const { closeUnexpectedRefundAlert } = await import("../functions/_shared/unexpected-refunds.ts")
  const seen: unknown[][] = []
  const c: any = new Proxy({}, { get: (_t, k) => k === "then" ? (ok: any) => ok({ error: null }) : (...a: unknown[]) => { seen.push([k, ...a]); return c } })
  await closeUnexpectedRefundAlert(c, "rfnd_adopted")
  assert(seen.some((x) => x[0] === "eq" && x[1] === "details->>dedupe_key" && x[2] === "rfnd_adopted"))
  assert(seen.some((x) => x[0] === "update" && (x[1] as { status: string }).status === "resolved"))
})

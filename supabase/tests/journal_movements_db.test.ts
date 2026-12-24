// LED 7, 8, 14 and REF 9, 12-17 on a real Postgres: every movement at Razorpay is
// in the journal once, under its own id, and the organizer is never debited twice.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"

type W = Awaited<ReturnType<typeof world>>
type Sale = { pay: string; u: string; k: string; order: string; w: W; e: string }
const B = 100000, FEE = 6000
const rf = () => `rfnd_${crypto.randomUUID().replaceAll("-", "")}`
const admin = async () => { const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a]); return a }
const wallet = async (w: W) => (await one("select wallet_balance b from communities where id=$1", [w.c])).b

/** Books a ticket up to the point where Razorpay has captured the money. */
async function checkout(w: W, e: string, u: string, coupon?: { id: string; code: string }, discount = 0) {
  const hold = (await one("select reserve_ticket_capacity($1,$2,600) r", [e, u])).r; assert(hold.ok, JSON.stringify(hold))
  const pay = (await one(`insert into payments(registration_id,amount,status) values ($1,106000,'pending')
    on conflict (registration_id) do update set registration_id=excluded.registration_id returning id`, [hold.registration_id])).id
  const r = (await one("select prepare_payment_order($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '1 hour') r",
    [pay, hold.registration_id, u, e, w.c, coupon?.id ?? null, coupon?.code ?? null, discount, crypto.randomUUID().slice(0, 30)])).r
  assert(!r.error, JSON.stringify(r))
  const po = await one("select id, amount from payment_orders where payment_id=$1 order by created_at desc limit 1", [pay]), rz = `order_${crypto.randomUUID()}`
  await q("update payment_orders set razorpay_order_id=$2, local_status='active' where id=$1", [po.id, rz])
  await q("update payments set razorpay_order_id=$2 where id=$1", [pay, rz])
  return { pay, order: po.id as string, rz, amount: po.amount as number }
}
const confirm = async (c: { pay: string; rz: string; amount: number }, k: string) =>
  (await one("select confirm_payment_order($1,$2,$3,'INR',$4) r", [c.pay, c.rz, c.amount, k])).r
async function sell(o: { platformCoupon?: number; w?: W; e?: string; u?: string } = {}): Promise<Sale> {
  const w = o.w ?? await world(), e = o.e ?? await w.ev("published", B), u = o.u ?? await user()
  let cp
  if (o.platformCoupon) {
    cp = (await one("select save_coupon($1,null,'admin',$2,$3) r", [await admin(), JSON.stringify({ code: `C${crypto.randomUUID().slice(0, 8).toUpperCase()}`, discount_type: "flat", discount_value: o.platformCoupon }),
      JSON.stringify([{ scope_type: "community", community_id: w.c, event_id: null }])])).r.coupon
  }
  const c = await checkout(w, e, u, cp, o.platformCoupon ?? 0), k = `pay_${crypto.randomUUID()}`
  assertEquals((await confirm(c, k)).action, "confirmed")
  return { pay: c.pay, u, k, order: c.order, w, e }
}
const cancel = async (s: Sale) => (await one("select customer_cancel_registration_and_claim_refund($1,$2) r", [s.pay, s.u])).r
const complete = async (s: Sale, id: string, n: number, st = "processed") => (await one("select complete_payment_refund($1,true,$2,$3,$4,'x',false) r", [s.pay, id, st, n])).r
const settle = async (s: Sale, id: string, n: number, st = "processed") => (await one("select settle_payment_refund($1,$2,$3,$4) r", [s.pay, id, st, n])).r
const record = async (k: string, id: string, n: number, st = "processed", verified = false) =>
  (await one("select record_provider_refund($1,$2,$3,$4,$5) r", [id, k, n, st, verified])).r
/** External, clearing, Chigzo and organizer totals of one Razorpay payment. */
async function totals(k: string) {
  const r = await one(`select coalesce(sum(amount) filter (where account_kind='external'),0)::bigint x, coalesce(sum(amount) filter (where account_kind='clearing'),0)::bigint c,
    coalesce(sum(amount) filter (where account_kind='platform'),0)::bigint p, coalesce(sum(amount) filter (where account_kind='organizer_wallet'),0)::bigint o
    from financial_journal where razorpay_payment_id=$1 or sale_id=(select id from payment_sales where razorpay_payment_id=$1)`, [k])
  assertEquals(r.x + r.c + r.p + r.o, 0, "every entry balances")
  return [r.x, r.c, r.p, r.o]
}
const byId = async (id: string) => (await one("select refund_recorded($1) n", [id])).n
const clawed = async (s: Sale) => (await one("select count(*) n from financial_journal where entry_type='organizer_clawback' and sale_id=(select id from payment_sales where razorpay_payment_id=$1)", [s.k])).n
const state = (s: Sale) => one("select refund_status r, refund_claim_state c, refund_amount_due d, refunded_amount a from payments where id=$1", [s.pay])
const five = (f: () => Promise<unknown>) => Promise.all([f(), f(), f(), f(), f()])

t("ordinary sale and refund: exactly the entries they had before", async () => {
  const s = await sell(); await cancel(s); const id = rf(); await complete(s, id, B)
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals(await byId(id), B)
  assertEquals(await q(`select entry_type t, account_kind::text k, amount a from financial_journal where clawback_id is not null and sale_id=(select id from payment_sales where razorpay_payment_id=$1) order by amount`, [s.k]),
    [{ t: "organizer_clawback", k: "organizer_wallet", a: -B }, { t: "platform_coupon_funding", k: "platform", a: 0 }, { t: "customer_refund", k: "external", a: B }])
  await five(() => settle(s, id, B)); await five(() => record(s.k, id, B))
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0])
})

t("late payment for a cancelled event: money in and full refund out, Chigzo and organizer zero", async () => {
  const w = await world(), e = await w.ev("published", B), c = await checkout(w, e, await user()), k = `pay_${crypto.randomUUID()}`
  await side("update events set status='cancelled' where id=$1", [e])
  const r = await Promise.all([1, 2, 3, 4, 5].map(() => confirm(c, k)))
  assertEquals(new Set(r.map((x) => x.action)), new Set(["refund_required"])); assertEquals(await totals(k), [-106000, 106000, 0, 0])
  assert((await one("select claim_payment_refund($1,'late',106000) r", [c.pay])).r.ok)
  const s = { pay: c.pay, k } as Sale, id = rf()
  await Promise.all([complete(s, id, 106000), record(k, id, 106000), record(k, id, 106000)]); await settle(s, id, 106000)
  assertEquals(await totals(k), [0, 0, 0, 0]); assertEquals(await byId(id), 106000); assertEquals(await wallet(w), 0)
})

t("late payment for a full event: recorded as owed back", async () => {
  const w = await world(), e = await w.ev("published", B), c = await checkout(w, e, await user()), k = `pay_${crypto.randomUUID()}`
  await side("update events set capacity=1, booked_count=1 where id=$1", [e])
  assertEquals((await confirm(c, k)).action, "refund_required"); assertEquals(await totals(k), [-106000, 106000, 0, 0])
})

for (const [reason, amount] of [["duplicate_capture", 106000], ["capture_amount_mismatch", 50000]] as const) {
  t(`${reason}: recorded in and out once, the booking untouched, five times at once`, async () => {
    const s = await sell(), k = `pay_${crypto.randomUUID()}`
    const claims = await Promise.all([1, 2, 3, 4, 5].map(async () => (await one("select claim_capture_refund($1,$2,$3,$4) r", [s.order, reason, amount, k])).r))
    assertEquals(claims.filter((c) => c.ok).length, 1); assertEquals(await totals(k), [-amount, amount, 0, 0])
    const ob = claims.find((c) => c.ok).obligation_id, id = rf()
    const done = async () => (await one("select complete_capture_refund($1,true,$2,'processed',$3) r", [ob, id, amount])).r
    await Promise.all([done(), record(k, id, amount), done(), record(k, id, amount), done()])
    assertEquals(await totals(k), [0, 0, 0, 0]); assertEquals(await byId(id), amount)
    assertEquals(await totals(s.k), [-106000, 0, FEE, B]); assertEquals(await wallet(s.w), B)
  })
}

t("a payment recorded as owed back can never become a booking as well", async () => {
  const w = await world(), e = await w.ev("published", B), c = await checkout(w, e, await user()), k = `pay_${crypto.randomUUID()}`
  await q("select record_unbooked_capture($1,106000,$2,$3)", [k, c.pay, e])
  await denied(confirm(c, k), "owed back"); assertEquals(await totals(k), [-106000, 106000, 0, 0])
})

t("refunded above what was owed: the extra is Chigzo's, the organizer pays only the usual amount", async () => {
  const s = await sell(); await cancel(s); const id = rf()
  await five(() => complete(s, id, B + 3900)); await five(() => record(s.k, id, B + 3900))
  assertEquals(await totals(s.k), [-FEE + 3900, 0, FEE - 3900, 0]); assertEquals(await byId(id), B + 3900)
  assertEquals([await wallet(s.w), await clawed(s), (await state(s)).a], [0, 1, B + 3900])
  // And a second, separate refund after completion.
  const more = rf(); await five(() => record(s.k, more, 2100)); await settle(s, more, 2100)
  assertEquals(await totals(s.k), [0, 0, 0, 0]); assertEquals([await wallet(s.w), await clawed(s)], [0, 1])
  assertEquals((await one("select razorpay_refund_id i from payments where id=$1", [s.pay])).i, id, "the booking keeps the refund that completed it")
})

t("part refunded outside: recorded at once, the rest stays owed, nothing sent or debited twice", async () => {
  const s = await sell({ platformCoupon: 10000 }); await cancel(s); const a = rf(), b = rf()
  await five(() => settle(s, a, 30000))
  assertEquals(await totals(s.k), [-96000 + 30000, -30000, FEE - 10000, B]); assertEquals((await state(s)).d, 90000)
  assertEquals(await wallet(s.w), B, "not before the whole refund is complete")
  await Promise.all([complete(s, b, 60000), record(s.k, b, 60000)]); await five(() => settle(s, b, 60000))
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([await byId(a), await byId(b)], [30000, 60000])
  assertEquals([await wallet(s.w), await clawed(s), (await state(s)).a], [0, 1, 90000])
})

t("our refund arrives but another part fails: the rest is owed again, not closed", async () => {
  const s = await sell(); await cancel(s); const a = rf(), b = rf()
  await record(s.k, a, 30000, "pending"); await complete(s, b, 70000, "pending")
  assertEquals((await settle(s, b, 70000)).partial, true)
  assertEquals([(await state(s)).r, (await state(s)).d, await wallet(s.w)], ["failed", B, B])
  await record(s.k, a, 30000, "failed"); assertEquals(await totals(s.k), [-106000 + 70000, -70000, FEE, B])
  assert((await one("select claim_payment_refund($1,'x',$2) r", [s.pay, B])).r.ok); const c = rf(); await complete(s, c, 30000)
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([await wallet(s.w), await clawed(s)], [0, 1])
})

const end = async (e: string) => {
  await side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 minute' where id=$1", [e])
  await q("insert into provider_settlements(razorpay_payment_id,settlement_id,settled_at,amount,fee) select razorpay_payment_id,'setl_test',now(),gross_amount,0 from payment_sales where event_id=$1 on conflict do nothing", [e])
}
const avail = async (e: string) => { const r = (await one("select compute_event_payout_availability($1,null) r", [e])).r; return [r.payout_eligible, r.outside_refunds, r.available_payable] }

t("Dashboard refund on a valid ticket: recorded, payout blocked, then Chigzo bears it", async () => {
  const s = await sell(); await end(s.e); assertEquals(await avail(s.e), [true, false, B])
  const id = rf(); await record(s.k, id, 40000, "pending"); assertEquals((await avail(s.e))[0], false, "also while it is on its way")
  const r = await five(() => record(s.k, id, 40000)) as { unresolved: boolean }[]; assert(r.every((x) => x.unresolved))
  assertEquals(await totals(s.k), [-106000 + 40000, -40000, FEE, B]); assertEquals(await avail(s.e), [false, true, 0])
  const a = await admin(), loss = (u: string, aal: string, why = "Agreed with the customer by email") => as(u, "select admin_accept_refund_loss($1,$2) r", [s.k, why], aal)
  await denied(loss(s.w.owner, "aal2")); await denied(loss(a, "aal1"), "mfa"); await denied(loss(a, "aal2-old"), "mfa_fresh")
  assertEquals((await loss(a, "aal2", "short")).rows[0].r.ok, false)
  const ok = (await five(() => loss(a, "aal2")) as { rows: { r: { ok: boolean } }[] }[]).filter((x) => x.rows[0].r.ok); assertEquals(ok.length, 1)
  assertEquals(await totals(s.k), [-66000, 0, FEE - 40000, B]); assertEquals(await avail(s.e), [true, false, B]); assertEquals(await wallet(s.w), B)
})

t("Dashboard refund on a valid ticket, ticket then cancelled: only the rest is sent, also after Chigzo accepted the first part", async () => {
  for (const accept of [false, true]) {
    const s = await sell({ platformCoupon: 10000 }); const a = rf(), b = rf(); await record(s.k, a, 40000)
    if (accept) assert((await as(await admin(), "select admin_accept_refund_loss($1,'Agreed with the customer') r", [s.k], "aal2")).rows[0].r.ok)
    await cancel(s); await complete(s, b, 50000)
    assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([await wallet(s.w), await clawed(s)], [0, 1])
  }
})

t("a completed refund that came back: owed again, sent again, organizer debited once", async () => {
  const s = await sell({ platformCoupon: 10000 }); await cancel(s); const a = rf(), b = rf(); await complete(s, a, 90000)
  assertEquals((await record(s.k, a, 90000, "failed")).needs_verification, true); assertEquals((await state(s)).r, "processed", "an unverified notice changes nothing")
  await denied(q("update payments set refund_status='failed' where id=$1", [s.pay]), "completed refund")
  await five(() => record(s.k, a, 90000, "failed", true))
  assertEquals(await totals(s.k), [-96000, 90000, FEE, 0]); assertEquals(await state(s), { r: "failed", c: "failed", d: 90000, a: 90000 })
  await five(() => record(s.k, a, 90000)); await settle(s, a, 90000)
  assertEquals((await state(s)).r, "failed", "an old 'processed' notice does not close it")
  assertEquals((await one("select count(*) n from admin_alerts where details->>'dedupe_key'=$1", [`returned:${a}`])).n, 1)
  const claims = await Promise.all([1, 2, 3].map(async () => (await one("select claim_payment_refund($1,'x',90000) r", [s.pay])).r)); assertEquals(claims.filter((c) => c.ok).length, 1)
  await Promise.all([complete(s, b, 90000), record(s.k, b, 90000)]); await five(() => settle(s, b, 90000))
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([(await state(s)).r, await wallet(s.w), await clawed(s)], ["processed", 0, 1])
  assertEquals((await one("select count(*) n from payment_refund_history where payment_id=$1 and refund_status='processed'", [s.pay])).n, 1)
})

t("an extra-payment refund that came back is owed again", async () => {
  const s = await sell(), k = `pay_${crypto.randomUUID()}`, claim = async () => (await one("select claim_capture_refund($1,'duplicate_capture',106000,$2) r", [s.order, k])).r
  const done = async (ob: string, id: string) => (await one("select complete_capture_refund($1,true,$2,'processed',106000) r", [ob, id])).r
  const a = rf(), b = rf(); await done((await claim()).obligation_id, a); assertEquals((await claim()).already_refunded, true)
  await record(k, a, 106000, "failed", true); assertEquals(await totals(k), [-106000, 106000, 0, 0])
  const again = await claim(); assertEquals([again.ok, again.returned], [true, 1]); await done(again.obligation_id, b); assertEquals(await totals(k), [0, 0, 0, 0])
})

t("a refund that came back after the customer booked again: the new booking is untouched, the old money is sent", async () => {
  const s = await sell(); await cancel(s); const a = rf(), b = rf(); await complete(s, a, B)
  const s2 = await sell({ w: s.w, e: s.e, u: s.u }); assertEquals(s2.pay, s.pay)
  await record(s.k, a, B, "failed", true); assertEquals(await totals(s.k), [-106000, B, FEE, 0])
  assertEquals((await one("select status from payments where id=$1", [s.pay])).status, "success"); assertEquals(await totals(s2.k), [-106000, 0, FEE, B])
  const owed = async () => (await q("select owed, attempt from list_returned_refunds_owed() where razorpay_payment_id=$1", [s.k]))
  assertEquals(await owed(), [{ owed: B, attempt: 1 }]); await five(() => record(s.k, b, B)); assertEquals(await owed(), [])
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([await wallet(s.w), await clawed(s)], [B, 1])
  assertEquals((await one("select refund_status r from payment_refund_history where razorpay_payment_id=$1", [s.k])).r, "processed")
})

t("adopting a refund for a Chigzo coupon: customer price and coupon cost, wallet debited at once", async () => {
  const s = await sell({ platformCoupon: 10000 }), a = await admin()
  const job = (await one("insert into event_cancellation_jobs(event_id,status) values ($1,'processing') returning id", [s.e])).id
  const reg = (await one("select registration_id r from payments where id=$1", [s.pay])).r
  const task = (await one("insert into refund_task_queue(job_id,event_id,registration_id,payment_id,amount,status) values ($1,$2,$3,$4,90000,'manual_review') returning id", [job, s.e, reg, s.pay])).id
  const id = rf(), r = (await one("select admin_adopt_provider_refund($1,$2,$3,'checked') r", [task, a, id])).r
  assertEquals([r.ok, r.amount, r.clawback_state], [true, 90000, "done"], JSON.stringify(r))
  assertEquals(await totals(s.k), [-FEE, 0, FEE, 0]); assertEquals([await wallet(s.w), await clawed(s)], [0, 1])
  assertEquals(await one("select refund_amount a, organizer_clawed o, platform_coupon_cost_reversed p from payment_refund_history where payment_id=$1", [s.pay]), { a: 90000, o: B, p: 10000 })
  assert((await one("select admin_adopt_provider_refund($1,$2,$3,'again') r", [task, a, id])).r.error)
})

t("comparison with Razorpay: silent when equal, one alert when not, closed when explained", async () => {
  const s = await sell(), item = (refunded: number, id = s.k) => JSON.stringify([{ id, order_id: null, amount: 106000, refunded }])
  const cmp = async (x: string, final = true) => (await one("select compare_provider_payments($1,$2) r", [x, final])).r
  const alerts = async () => (await q("select status from admin_alerts where details->>'dedupe_key'=$1", [`journal_diff:${s.k}`])).map((r) => r.status)
  assertEquals((await cmp(item(0))).different, []); assertEquals((await cmp(item(0, "pay_someoneElse"))).compared, 0)
  assertEquals((await cmp(item(5000), false)).different, [{ id: s.k, razorpay: 101000, journal: 106000 }]); assertEquals(await alerts(), [])
  await cmp(item(5000)); await cmp(item(5000)); assertEquals(await alerts(), ["open"])
  await record(s.k, rf(), 5000); await cmp(item(5000)); assertEquals(await alerts(), ["resolved"])
})

t("comparison finds a payment that came and went without any entry", async () => {
  const w = await world(), e = await w.ev("published", B), c = await checkout(w, e, await user()), k = `pay_${crypto.randomUUID()}`, id = rf()
  await side("update payments set status='refunded', razorpay_payment_id=$2, refund_status='processed', razorpay_refund_id=$3 where id=$1", [c.pay, k, id]) // as recorded before this rule existed
  const cmp = async () => (await one("select compare_provider_payments($1,false) r", [JSON.stringify([{ id: k, order_id: c.rz, amount: 106000, refunded: 106000 }])])).r.different.length
  assertEquals(await cmp(), 1)
  await record(k, id, 106000); assertEquals(await cmp(), 0); assertEquals(await totals(k), [0, 0, 0, 0]); assertEquals(await byId(id), 106000)
})

t("the same refund id with another amount or payment is refused", async () => {
  const s = await sell(), id = rf(); await record(s.k, id, 5000); await denied(record(s.k, id, 6000), "recorded before"); assertEquals((await totals(s.k))[1], -5000)
  assertEquals((await record("pay_notOurs", rf(), 5000)).unknown, true)
})

t("any order of notices ends in the same place", async () => {
  // Refunds of one sale, split and repeated at random, reported by the webhook and the worker in any order.
  await Promise.all(Array.from({ length: 24 }, async (_, n) => {
    let seed = n * 7919 + 13; const rnd = (m: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % m
    const s = await sell({ platformCoupon: n % 2 ? 10000 : undefined }), due = n % 2 ? 90000 : B; await cancel(s)
    const first = 1000 + rnd(due - 2000), extra = n % 3 ? 0 : 1 + rnd(FEE), parts = [[rf(), first], [rf(), due - first + extra]] as [string, number][]
    const calls = parts.flatMap(([id, a]) => [() => record(s.k, id, a), () => settle(s, id, a), () => record(s.k, id, a), () => settle(s, id, a)])
    for (let i = calls.length - 1; i > 0; i--) { const j = rnd(i + 1); [calls[i], calls[j]] = [calls[j], calls[i]] }
    for (const c of calls) await c()
    assertEquals(await totals(s.k), [-FEE + extra, 0, FEE - extra, 0], `order ${n}`); assertEquals([await wallet(s.w), await clawed(s)], [0, 1])
    for (const [id, a] of parts) assertEquals(await byId(id), a)
  }))
})

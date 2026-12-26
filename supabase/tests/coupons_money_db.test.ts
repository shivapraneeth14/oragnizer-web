// CPN-1..16, REF-1/8, TIX-04/08, DB-02/07 on a real Postgres: exact paise for
// every coupon type, zero refunds, limits, authority and terminal states.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"

type W = Awaited<ReturnType<typeof world>>
const admin = async () => { const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a]); return a }
const save = async (actor: string, kind: string, p: Record<string, unknown>, scopes: unknown[], id: string | null = null) =>
  (await one("select save_coupon($1,$2,$3,$4,$5) r", [actor, id, kind, JSON.stringify(p), JSON.stringify(scopes)])).r
const code = () => `C${crypto.randomUUID().slice(0, 8).toUpperCase()}`
const comm = (w: W) => [{ scope_type: "community", community_id: w.c, event_id: null }]
const wallet = async (w: W) => (await one("select wallet_balance b from communities where id=$1", [w.c])).b
const status = async (actor: string, id: string, kind: string, s: string) => (await one("select set_coupon_status($1,$2,$3,$4) r", [actor, id, kind, s])).r

async function order(w: W, e: string, uid: string, cp?: { id: string; code: string }, discount = 0) {
  const hold = (await one("select reserve_ticket_capacity($1,$2,600) r", [e, uid])).r
  assert(hold.ok, JSON.stringify(hold))
  const pay = (await one(`insert into payments(registration_id,amount,status) values ($1,106000,'pending')
    on conflict (registration_id) do update set registration_id=excluded.registration_id returning id`, [hold.registration_id])).id
  const r = (await one("select prepare_payment_order($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '1 hour') r",
    [pay, hold.registration_id, uid, e, w.c, cp?.id ?? null, cp?.code ?? null, discount, crypto.randomUUID().slice(0, 30)])).r
  return { r, pay, reg: hold.registration_id as string }
}
async function capture(o: { pay: string; r: any }) {
  const po = await one("select id, amount from payment_orders where payment_id=$1 order by created_at desc limit 1", [o.pay])
  const rz = `order_${crypto.randomUUID()}`
  await q("update payment_orders set razorpay_order_id=$2, local_status='active' where id=$1", [po.id, rz])
  await q("update payments set razorpay_order_id=$2 where id=$1", [o.pay, rz])
  const r = (await one("select confirm_payment_order($1,$2,$3,'INR',$4) r", [o.pay, rz, po.amount, `pay_${crypto.randomUUID()}`])).r
  return { ...r, amount: po.amount }
}
const cancel = async (pay: string, u: string) => (await one("select customer_cancel_registration_and_claim_refund($1,$2) r", [pay, u])).r
const zeroSum = async (pay: string) => assertEquals((await q(`select group_id from financial_journal where sale_id in (select id from payment_sales where payment_id=$1)
  group by group_id having sum(amount)<>0`, [pay])).length, 0)

// base 1000.00, fee 60.00 — the table in final_ruels.md §CPN
for (const [name, kind, type, value, disc, pays, earns, promo] of [
  ["no coupon", null, null, 0, 0, 106000, 100000, 0],
  ["organizer flat 100", "organizer", "flat", 10000, 10000, 96000, 90000, 0],
  ["organizer 10%", "organizer", "percentage", 10, 10000, 96000, 90000, 0],
  ["organizer 100%", "organizer", "percentage", 100, 100000, 6000, 0, 0],
  ["platform flat 100", "admin", "flat", 10000, 10000, 96000, 100000, 10000],
  ["platform 10%", "admin", "percentage", 10, 10000, 96000, 100000, 10000],
  ["platform 100%", "admin", "percentage", 100, 100000, 6000, 100000, 100000],
] as const) {
  t(`matrix ${name}: sale and customer cancellation to the paisa`, async () => {
    const w = await world(); const e = await w.ev("published", 100000); const u = await user()
    let cp
    if (kind) {
      const s = await save(kind === "admin" ? await admin() : w.owner, kind, { code: code(), discount_type: type, discount_value: value }, comm(w))
      assert(s.ok, JSON.stringify(s)); cp = s.coupon
    }
    const o = await order(w, e, u, cp, disc); assert(!o.r.error, JSON.stringify(o.r))
    const c = await capture(o); assertEquals([c.action, c.amount], ["confirmed", pays])
    assertEquals(await wallet(w), earns)
    const s = await one("select * from payment_sales where payment_id=$1", [o.pay])
    assertEquals([s.gross_amount, s.ticket_amount, s.platform_fee, s.discount_amount, s.platform_coupon_cost], [pays, earns, 6000, disc, promo])
    await zeroSum(o.pay)
    const r = await cancel(o.pay, u); const due = 100000 - disc
    assertEquals([r.ok, r.amount, r.settled_zero], [true, due, due === 0])
    if (due > 0) {
      assertEquals(await wallet(w), earns, "nothing leaves the wallet before the provider refund is processed")
      const done = (await one("select complete_payment_refund($1,true,$2,'processed',$3,'x',false) r", [o.pay, `rfnd_${crypto.randomUUID()}`, due])).r
      assert(!done.error, JSON.stringify(done))
    }
    assertEquals(await wallet(w), 0)
    await zeroSum(o.pay)
    const p = await one("select status, refund_status, refund_claim_state, refunded_amount from payments where id=$1", [o.pay])
    assertEquals(p, { status: "refunded", refund_status: "processed", refund_claim_state: "issued", refunded_amount: due })
    const h = await q("select refund_status, refund_amount, organizer_clawed, platform_coupon_cost_reversed, fee_kept from payment_refund_history where payment_id=$1", [o.pay])
    assertEquals(h, [{ refund_status: "processed", refund_amount: due, organizer_clawed: earns, platform_coupon_cost_reversed: promo, fee_kept: 6000 }])
    assertEquals((await cancel(o.pay, u)).already_cancelled, true)
    assertEquals(await wallet(w), 0, "a repeated cancel changes nothing")
  })
}

t("a completed refund stays completed whatever arrives late, and the customer can book again", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user()
  const o = await order(w, e, u); await capture(o); await cancel(o.pay, u)
  const id = `rfnd_${crypto.randomUUID()}`
  assertEquals((await one("select complete_payment_refund($1,true,$2,'pending',100000,'x',false) r", [o.pay, id])).r.error, undefined)
  const settle = (s: string) => one("select settle_payment_refund($1,$2,$3,100000) r", [o.pay, id, s])
  await settle("processed"); assertEquals(await wallet(w), 0)
  for (const s of ["pending", "queued", "processed"]) assertEquals((await settle(s)).r.ok, true)
  const state = () => one("select p.refund_status a, h.refund_status b from payments p join payment_refund_history h on h.payment_id=p.id where p.id=$1", [o.pay])
  assertEquals(await state(), { a: "processed", b: "processed" }); assertEquals(await wallet(w), 0)
  await denied(q("update payment_refund_history set refund_status='pending' where payment_id=$1", [o.pay]), "completed refund")
  await denied(q("update payments set refund_status='failed' where id=$1", [o.pay]), "completed refund")
  const again = await order(w, e, u); assert(!again.r.error, JSON.stringify(again.r))
  assertEquals((await capture(again)).action, "confirmed"); assertEquals(await wallet(w), 100000)
})

t("a notice for part of the money owed never closes the refund", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user()
  const o = await order(w, e, u); await capture(o); await cancel(o.pay, u)
  const settle = async (id: string, n: number) => (await one("select settle_payment_refund($1,$2,'processed',$3) r", [o.pay, id, n])).r
  assertEquals((await settle("rfnd_partOutside1", 30000)).partial, true)
  assertEquals((await one("select refund_status from payment_refund_history where payment_id=$1", [o.pay])).refund_status, "requested")
  assertEquals(await wallet(w), 100000)
  // The rest (70000) is sent by us and recorded as the whole amount.
  const r = (await one("select complete_payment_refund($1,true,'rfnd_theRest0001','pending',100000,'x',false) r", [o.pay])).r; assert(!r.error, JSON.stringify(r))
  assertEquals((await settle("rfnd_theRest0001", 70000)).settled, true)
  assertEquals(await one("select refund_status, refunded_amount from payments where id=$1", [o.pay]), { refund_status: "processed", refunded_amount: 100000 })
  assertEquals(await wallet(w), 0); await zeroSum(o.pay)
})

t("a zero settlement can never close a refund that is really owed", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user()
  const o = await order(w, e, u); await capture(o); await cancel(o.pay, u)
  assert((await one("select settle_payment_refund($1,null,'processed',0) r", [o.pay])).r.error)
  assertEquals((await one("select refund_status from payment_refund_history where payment_id=$1", [o.pay])).refund_status, "requested")
  assertEquals(await wallet(w), 100000)
})

t("percentages round down to the paisa and large prices do not overflow", async () => {
  const w = await world(); const u = await user()
  const cp = (await save(w.owner, "organizer", { code: code(), discount_type: "percentage", discount_value: 33 }, comm(w))).coupon
  const e = await w.ev("published", 9999); const o = await order(w, e, u, cp, 3299)
  assertEquals((await one("select discount_amount d, customer_ticket_amount c, platform_fee f from payment_orders where payment_id=$1", [o.pay])), { d: 3299, c: 6700, f: 600 })
  const big = await w.ev("published", 1000000000); const b = await order(w, big, await user(), cp, 330000000)
  assert(!b.r.error, JSON.stringify(b.r)); assertEquals((await capture(b)).action, "confirmed")
  assertEquals(await wallet(w), 670000000)
  await denied(w.ev("published", 1000000001), "events_price_technical_max")
})

t("a tampered or stale discount is refused", async () => {
  const w = await world(); const e = await w.ev("published", 100000)
  const cp = (await save(w.owner, "organizer", { code: code(), discount_type: "flat", discount_value: 10000 }, comm(w))).coupon
  assert((await order(w, e, await user(), cp, 90000)).r.error)
  await denied(as(await user(), "select prepare_payment_order(null,null,null,null,null,null,null,0::bigint,null,now())"), "permission denied")
})

t("cancelling closes exactly 24 hours before the start, in the database", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user(); const o = await order(w, e, u); await capture(o)
  await side("update events set start_date=now()+interval '24 hours' where id=$1", [e])
  assertEquals((await cancel(o.pay, u)).error, "cancellation_closed")
  assertEquals((await one("select status from registrations where id=$1", [o.reg])).status, "confirmed")
  await side("update events set start_date=now()+interval '24 hours 5 seconds' where id=$1", [e])
  assertEquals((await cancel(o.pay, u)).ok, true)
})

t("rebooked for free after a refund: the new ticket cancels, the old refund is not repeated", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user(); const o = await order(w, e, u); await capture(o)
  await cancel(o.pay, u); await one("select complete_payment_refund($1,true,$2,'processed',100000,'x',false) r", [o.pay, `rfnd_${crypto.randomUUID()}`])
  await side("update events set price=0 where id=$1", [e])
  assertEquals((await one("select register_free_event($1,$2) r", [e, u])).r.ok, true)
  const r = await cancel(o.pay, u); assertEquals([r.ok, r.already_refunded, r.decremented_capacity], [true, true, true])
  assertEquals(await one("select r.status, e.booked_count n from registrations r join events e on e.id=r.event_id where r.id=$1", [o.reg]), { status: "cancelled", n: 0 })
  assertEquals((await one("select count(*)::int n from payment_refund_history where payment_id=$1", [o.pay])).n, 1)
  assertEquals(await wallet(w), 0)
})

t("money arriving after a free ticket was issued is refunded in full, not a second seat", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user(); const o = await order(w, e, u)
  await side("update events set price=0 where id=$1", [e])
  assertEquals((await one("select register_free_event($1,$2) r", [e, u])).r.ok, true)
  const c = await capture(o); assertEquals(c.action, "refund_required")
  assertEquals((await one("select refund_amount_due d from payments where id=$1", [o.pay])).d, 106000)
  assertEquals(await one("select r.status, e.booked_count n from registrations r join events e on e.id=r.event_id where r.id=$1", [o.reg]), { status: "confirmed", n: 1 })
  assertEquals(await wallet(w), 0)
})

t("limits: ten buyers race for one use; a re-quote does not count itself", async () => {
  const w = await world(); const e = await w.ev("published", 100000)
  const cp = (await save(w.owner, "organizer", { code: code(), discount_type: "flat", discount_value: 10000, max_uses: 1, max_uses_per_user: 1 }, comm(w))).coupon
  const people = await Promise.all(Array.from({ length: 10 }, () => user()))
  const all = await Promise.all(people.map((u) => order(w, e, u, cp, 10000)))
  const won = all.findIndex((x) => !x.r.error); assertEquals(all.filter((x) => !x.r.error).length, 1)
  const again = await order(w, e, people[won], cp, 10000); assert(!again.r.error, JSON.stringify(again.r))
  assertEquals((await one("select count(*)::int n from coupon_redemptions where coupon_id=$1 and status='reserved'", [cp.id])).n, 1)
})

t("editing: bad input names the field; a limit already reached can be kept but not lowered", async () => {
  const w = await world(); const e = await w.ev("published", 100000)
  for (const [k, v] of [["discount_value", "abc"], ["discount_value", "99999999999999"], ["max_uses", "-1"], ["max_uses", "1.5"]]) {
    assertEquals((await save(w.owner, "organizer", { code: code(), discount_type: "flat", discount_value: 100, [k]: v }, comm(w))).field, k)
  }
  assertEquals((await save(w.owner, "organizer", { code: code(), discount_type: "percentage", discount_value: 101 }, comm(w))).code, "invalid_percentage")
  const p = { code: code(), discount_type: "flat", discount_value: 10000, max_uses: 5, max_uses_per_user: 2 }
  const cp = (await save(w.owner, "organizer", p, comm(w))).coupon
  for (let i = 0; i < 3; i++) await capture(await order(w, e, await user(), cp, 10000))
  await side("update coupon_redemptions set user_id=null where coupon_id=$1", [cp.id])   // three deleted accounts
  assert((await save(w.owner, "organizer", { ...p, description: "New text" }, comm(w), cp.id)).ok)
  assert((await save(w.owner, "organizer", { ...p, max_uses: 2 }, comm(w), cp.id)).error)
  const row = await one("select details from audit_log where target_id=$1 and action like 'coupon%' order by created_at desc limit 1", [cp.id])
  assertEquals(row.details.changes.description, { from: null, to: "New text" })
})

t("authority: event staff see and manage only their event's coupons; admin can stop but not edit an organizer's", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const e2 = await w.ev("published", 100000); const s = await user("Staff"); const a = await admin()
  await w.grant(s, ["coupons.manage"], e)
  const scope = (id: string) => [{ scope_type: "event", community_id: w.c, event_id: id }]
  const p = () => ({ code: code(), discount_type: "flat", discount_value: 1000 })
  const mine = await save(s, "organizer", p(), scope(e)); assert(mine.ok, JSON.stringify(mine))
  assertEquals((await save(s, "organizer", p(), scope(e2))).code, "forbidden_scope")
  assertEquals((await save(s, "organizer", p(), comm(w))).code, "forbidden_scope")
  const whole = (await save(w.owner, "organizer", p(), comm(w))).coupon
  const list = async (u: string, k: string) => (await one("select list_managed_coupons($1,$2) r", [u, k])).r.map((c: any) => c.id)
  assertEquals(await list(s, "organizer"), [mine.coupon.id])
  assertEquals((await list(w.owner, "organizer")).length, 2)
  assertEquals(await list(await user(), "organizer"), []); assertEquals(await list(w.owner, "admin").then((x) => x.length), 2)
  const opt = (await one("select coupon_scope_options($1,'organizer') r", [s])).r
  assertEquals([opt.events.map((x: any) => x.id), opt.communities[0].whole_community], [[e], false])
  assertEquals((await status(s, whole.id, "organizer", "paused")).code, "forbidden")
  assertEquals((await save(a, "admin", { ...p(), code: whole.code, discount_value: 9000 }, comm(w), whole.id)).code, "forbidden_scope")
  assert((await status(a, whole.id, "admin", "paused")).ok)
  assertEquals((await one("select count(*)::int n from notifications where user_id=$1 and type='coupon_disabled'", [w.owner])).n, 1)
  assertEquals((await status(a, whole.id, "admin", "active")).code, "forbidden")
  // Archive races with resume: archived is final whichever runs first.
  await Promise.all([status(w.owner, whole.id, "organizer", "archived"), status(w.owner, whole.id, "organizer", "active")])
  assertEquals((await one("select status from coupons where id=$1", [whole.id])).status, "archived")
  assertEquals((await status(w.owner, whole.id, "organizer", "active")).code, "archived_terminal")
  assert((await one("select count(*)::int n from organizer_activity where target_id=$1", [whole.id])).n >= 3)
  await denied(as(w.owner, "select set_coupon_status($1,$2,'organizer','active')", [w.owner, whole.id]), "permission denied")
})

t("finished money states cannot be reopened, even by the service role", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const o = await order(w, e, await user()); await capture(o)
  await denied(q("update payments set status='pending' where id=$1", [o.pay]), "cannot change")
  await denied(q("update payment_orders set local_status='active' where payment_id=$1", [o.pay]), "cannot change")
  await denied(q("update payment_sales set ticket_amount=ticket_amount+1 where payment_id=$1", [o.pay]))
})

t("refund finished: a refunded late or second payment stops blocking account deletion and community closure", async () => {
  const w = await world(); const e = await w.ev("published", 100000); const u = await user(); const o = await order(w, e, u)
  const codes = async () => ({
    person: (await one("select account_deletion_blockers($1) r", [u])).r.map((b: { code: string }) => b.code),
    community: (await one("select community_closure_blockers($1) r", [w.c])).r.map((b: { code: string }) => b.code),
  })
  // Too late: the event is over when the money arrives.
  await side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 hour' where id=$1", [e])
  assertEquals((await capture(o)).action, "refund_required")
  assertEquals(await codes(), { person: ["refund_outstanding"], community: ["refunds_outstanding"] })
  assertEquals((await one("select claim_payment_refund($1,null,106000) r", [o.pay])).r.error, undefined)
  await one("select complete_payment_refund($1,true,$2,'processed',106000) r", [o.pay, `rfnd_${crypto.randomUUID()}`])
  assertEquals((await one("select local_status s from payment_orders where payment_id=$1", [o.pay])).s, "refund_required")
  assertEquals(await codes(), { person: [], community: [] })
  // A second capture of another order of the same booking is owed until it is refunded too.
  const second = `pay_${crypto.randomUUID()}`
  await side("update payment_orders set local_status='duplicate_capture', razorpay_payment_id=$2, captured_amount=106000 where payment_id=$1", [o.pay, second])
  assertEquals(await codes(), { person: ["refund_outstanding"], community: ["refunds_outstanding"] })
})

t("1-99 paise: the database refuses the checkout, keeps the coupon and seat free, and never shrinks the discount", async () => {
  const w = await world()
  // [price, coupon off, code expected]; fee is 6%
  for (const [price, off, want] of [[900, 899, "below_minimum_payment"], [1000, 1000, "below_minimum_payment"], [2000, 1999, "below_minimum_ticket"], [2000, 1901, "below_minimum_ticket"], [2000, 1900, null], [2000, 2000, null]] as const) {
    const e = await w.ev("published", price), u = await user()
    const cp = (await save(w.owner, "organizer", { code: code(), discount_type: "flat", discount_value: off }, comm(w))).coupon
    const o = await order(w, e, u, cp, off)
    assertEquals(o.r.code ?? null, want, `${price}-${off}: ${JSON.stringify(o.r)}`)
    const n = await one("select (select count(*) from payment_orders where payment_id=$1) o, (select count(*) from coupon_redemptions where payment_id=$1) c", [o.pay])
    assertEquals(n, want ? { o: 0, c: 0 } : { o: 1, c: 1 })
    if (!want) assertEquals([o.r.order.discount_amount, o.r.order.customer_ticket_amount], [off, price - off])
  }
  await denied(q("insert into events(community_id,title,start_date,end_date,status,price) values ($1,'x',now()+interval '1 day',now()+interval '2 days','draft',99)", [w.c]), "at least ₹1")
  const e = await w.ev("published", 100); await denied(q("update events set price=50 where id=$1", [e]), "at least ₹1")
})

t("1-99 paise: a booking and a checkout made before the rule are still honoured", async () => {
  const w = await world(), e = await w.ev("published", 2000), u = await user(); const o = await order(w, e, u)
  await side("update payment_orders set discount_amount=1950, customer_ticket_amount=50, organizer_share=50, amount=170 where payment_id=$1", [o.pay])
  assertEquals((await capture(o)).action, "confirmed")
  const r = await cancel(o.pay, u); assertEquals([r.ok, r.amount], [true, 50]) // still owed in full
})

t("nothing to pay: booked without Razorpay, paid by whoever funds the coupon, cancelled without a refund", async () => {
  const a = await admin()
  for (const kind of ["admin", "organizer"]) {
    const w = await world(), e = await w.ev("published", 50000), u = await user(); await side("update communities set commission_percent=0 where id=$1", [w.c])
    const cp = (await save(kind === "admin" ? a : w.owner, kind, { code: code(), discount_type: "percentage", discount_value: 100 }, comm(w))).coupon
    const o = await order(w, e, u, cp, 50000); assertEquals(o.r.order.amount, 0)
    const id = o.r.order.id, book = async (ref: string) => (await one("select confirm_payment_order($1,null,0,'INR',$2) r", [o.pay, ref])).r
    for (const bad of [`pay_${crypto.randomUUID()}`, `zero_${crypto.randomUUID()}`]) assertEquals((await book(bad)).code, "amount_mismatch")
    const all = await Promise.all(Array.from({ length: 5 }, () => book(`zero_${id}`)))
    assertEquals(all.map((x) => x.action).sort(), ["confirmed", "skipped", "skipped", "skipped", "skipped"])
    const earns = kind === "admin" ? 50000 : 0
    assertEquals(await wallet(w), earns); await zeroSum(o.pay)
    assertEquals(await one("select gross_amount g, ticket_amount t, platform_coupon_cost c from payment_sales where payment_id=$1", [o.pay]), { g: 0, t: earns, c: earns })
    const audit = JSON.stringify((await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r)
    assert(audit.includes('"stored_vs_primary_diff":0') && audit.includes('"stored_vs_ledger_diff":0'), audit.slice(0, 500))
    const r = await cancel(o.pay, u); assertEquals([r.ok, r.settled_zero, r.amount], [true, true, 0]); assertEquals(await wallet(w), 0); await zeroSum(o.pay)
    // The same person books again: a new order, not a clash with the first one.
    const o2 = await order(w, e, u); assertEquals([o2.r.error, o2.r.order?.amount], [undefined, 50000])
  }
  // A real payment can never be replaced by the marker.
  const w = await world(), e = await w.ev("published", 50000), u = await user(), o = await order(w, e, u)
  assertEquals((await one("select confirm_payment_order($1,null,0,'INR',$2) r", [o.pay, `zero_${o.r.order.id}`])).r.code, "amount_mismatch")
})

t("booked twice, cancelled twice: the customer can read both sales and refunds, others cannot", async () => {
  const w = await world(), e = await w.ev("published", 50000), u = await user()
  const cp = (await save(w.owner, "organizer", { code: code(), discount_type: "percentage", discount_value: 10 }, comm(w))).coupon
  let pay = "", refunds: string[] = []
  for (const [coupon, off] of [[undefined, 0], [cp, 5000]] as const) {
    const o = await order(w, e, u, coupon, off); assert(!o.r.error, JSON.stringify(o.r)); pay = o.pay
    assertEquals((await capture(o)).action, "confirmed")
    assertEquals((await cancel(o.pay, u)).ok, true)
    const id = `rfnd_${crypto.randomUUID()}`; refunds = [...refunds, id]
    const r = (await one("select complete_payment_refund($1,true,$2,'processed',$3,'x',false) r", [o.pay, id, 50000 - off])).r; assert(!r.error, JSON.stringify(r))
  }
  assertEquals((await one("select count(*)::int n from payments where id=$1", [pay])).n, 1, "the payment row is reused")
  // Exactly the columns the website and the phone app ask for.
  const sales = (who: string) => as(who, `select id, payment_id, razorpay_payment_id, gross_amount, platform_fee, platform_fee_gst, base_ticket_amount,
    customer_ticket_amount, discount_amount, coupon_code_snapshot, razorpay_order_id, captured_at, created_at from payment_sales where payment_id=$1 order by captured_at`, [pay])
  const back = (who: string) => as(who, `select h.id, h.payment_id, h.sale_id, h.source, h.razorpay_payment_id, h.razorpay_refund_id, h.amount, h.payment_amount, h.platform_fee,
    h.refund_amount, h.organizer_clawed, h.refund_status, h.created_at, h.updated_at, h.processed_at from payment_refund_history h where h.payment_id=$1 order by h.created_at`, [pay])
  const s: Record<string, unknown>[] = (await sales(u)).rows, h: Record<string, unknown>[] = (await back(u)).rows
  assertEquals(s.map((r) => [r.gross_amount, r.platform_fee, r.discount_amount, r.coupon_code_snapshot]), [[53000, 3000, 0, null], [48000, 3000, 5000, cp.code]])
  assertEquals(h.map((r) => [r.sale_id, r.refund_amount, r.refund_status, r.razorpay_refund_id]), [[s[0].id, 50000, "processed", refunds[0]], [s[1].id, 45000, "processed", refunds[1]]])
  assertEquals(h.map((r) => r.razorpay_payment_id), s.map((r) => r.razorpay_payment_id)); assert(s[0].razorpay_payment_id !== s[1].razorpay_payment_id)
  const stranger = await user("Stranger")
  assertEquals([(await sales(stranger)).rows, (await back(stranger)).rows], [[], []])
  await denied(as(null, "select id from payment_sales"), "permission denied"); await denied(as(null, "select id from payment_refund_history"), "permission denied")
  await denied(as(u, "select platform_coupon_cost from payment_sales"), "permission denied")
  await denied(as(u, "update payment_sales set gross_amount=1 where payment_id=$1", [pay]), "permission denied")
})

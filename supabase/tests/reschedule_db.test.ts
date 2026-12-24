// TIX-7 / REF-1: rescheduling keeps tickets valid, tells everyone, and gives only
// earlier bookings a refund until the new start.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, scan, side, t, user, world } from "./_db.ts"

type W = Awaited<ReturnType<typeof world>>
const wallet = async (w: W) => (await one("select wallet_balance b from communities where id=$1", [w.c])).b
const move = (who: string, e: string, start: string, end: string) =>
  as(who, `update events set start_date=date_trunc('minute',now()+interval '${start}'), end_date=date_trunc('minute',now()+interval '${end}') where id=$1`, [e])
const changes = async (e: string) => (await one("select count(*) n from event_schedule_changes where event_id=$1", [e])).n
const terms = async (u: string, e: string) => (await as(u, "select my_cancellation_terms($1) r", [e])).rows[0].r
const cancel = async (pay: string, u: string) => (await one("select customer_cancel_registration_and_claim_refund($1,$2) r", [pay, u])).r

async function buy(w: W, e: string, u?: string) {
  u ??= await user("Buyer")
  const hold = (await one("select reserve_ticket_capacity($1,$2,600) r", [e, u])).r; assert(hold.ok, JSON.stringify(hold))
  const pay = (await one(`insert into payments(registration_id,amount,status) values ($1,106000,'pending')
    on conflict (registration_id) do update set registration_id=excluded.registration_id returning id`, [hold.registration_id])).id
  const r = (await one("select prepare_payment_order($1,$2,$3,$4,$5,null,null,0,$6,now()+interval '1 hour') r", [pay, hold.registration_id, u, e, w.c, crypto.randomUUID().slice(0, 30)])).r
  assert(!r.error, JSON.stringify(r)); const rz = `order_${crypto.randomUUID()}`
  await q("update payment_orders set razorpay_order_id=$2, local_status='active' where id=$1", [r.order.id, rz])
  const done = async () => assertEquals((await one("select confirm_payment_order($1,$2,$3,'INR',$4) r", [pay, rz, r.order.amount, `pay_${crypto.randomUUID()}`])).r.action, "confirmed")
  return { u, pay, reg: hold.registration_id as string, done }
}
const sold = async (w: W, e: string, u?: string) => { const b = await buy(w, e, u); await b.done(); return b }

t("a rescheduled event: history, in-app notice with both schedules and the deadline, and the refund right", async () => {
  const w = await world(), e = await w.ev("published", 100000), b = await sold(w, e), staff = await user("Staff"); await w.grant(staff, ["events.edit"], e)
  assertEquals([(await terms(b.u, e)).rescheduled, (await terms(b.u, e)).in_time], [false, true])
  await move(staff, e, "5 hours", "8 hours")
  const h = await one("select changed_by, confirmed_bookings, new_end-new_start d from event_schedule_changes where event_id=$1", [e])
  assertEquals([h.changed_by, h.confirmed_bookings], [staff, 1])
  const n = await one("select title, body, payload from notifications where user_id=$1 and type='event_updated'", [b.u])
  assertEquals([n.title, n.payload.rescheduled], ["Event rescheduled", true])
  for (const x of ["Before: ", "Now: ", "stays valid", "Can't attend", "platform fee is not refunded"]) assert(n.body.includes(x), n.body)
  const m = await terms(b.u, e); assertEquals([m.rescheduled, m.in_time, m.cancel_until], [true, true, m.start]); assert(m.previous_start !== m.start)
  // Inside 24 hours, five clicks: one refund of the ticket, fee kept, seat and wallet right.
  const r = await Promise.all(Array.from({ length: 5 }, () => cancel(b.pay, b.u)))
  assertEquals(r.filter((x) => x.ok && !x.already_cancelled).length, 1); assertEquals(r.find((x) => !x.already_cancelled).amount, 100000)
  assertEquals((await one("select booked_count n from events where id=$1", [e])).n, 0)
  assertEquals((await one("select count(*) n from payment_refund_history where payment_id=$1", [b.pay])).n, 1)
  assertEquals((await one("select details->>'rescheduled' r from payment_audit_log where payment_id=$1 and action='booking_cancelled'", [b.pay])).r, "true")
  assertEquals(await terms(b.u, e), null)
})

t("bookings after the change follow the ordinary 24 hours, and a rebooking loses the special right", async () => {
  const w = await world(), e = await w.ev("published", 100000), early = await sold(w, e)
  const during = await buy(w, e)                     // agreed to the old date, pays after the change
  await move(w.owner, e, "5 hours", "8 hours"); await during.done()
  const late = await sold(w, e)
  assertEquals([(await terms(early.u, e)).in_time, (await terms(during.u, e)).in_time, (await terms(late.u, e)).in_time], [true, true, false])
  assertEquals((await cancel(late.pay, late.u)).error, "cancellation_closed")
  const free = await w.ev("published", 0), f = await w.ticket(free); await move(w.owner, free, "5 hours", "8 hours"); const g = await w.ticket(free)
  assertEquals([(await terms(f.u, free)).in_time, (await terms(g.u, free)).in_time], [true, false])
  // Refund finished, books again: the new booking knows the date.
  await cancel(early.pay, early.u)
  await side("update payments set status='refunded', refund_status='processed', refund_claim_state='issued', refunded_amount=100000 where id=$1", [early.pay])
  await sold(w, e, early.u); assertEquals((await terms(early.u, e)).rescheduled, false)
  assertEquals((await cancel(early.pay, early.u)).error, "cancellation_closed")
})

t("the refund right ends at the new start and at check-in; a refunded ticket cannot be scanned", async () => {
  const w = await world(), e = await w.ev("published", 100000), b = await sold(w, e), c = await sold(w, e), d = await sold(w, e)
  await move(w.owner, e, "5 hours", "8 hours")
  const code = async (r: string) => (await one("select qr_code c from registrations where id=$1", [r])).c
  const qr = await code(c.reg); assertEquals((await scan(w.owner, await code(b.reg))).code, "checked_in")
  assertEquals((await cancel(b.pay, b.u)).error, "not_refundable_attended")
  assertEquals((await cancel(c.pay, c.u)).ok, true); assertEquals((await scan(w.owner, qr)).ok, false)
  // Scanned and refunded at the same moment: exactly one of them happens.
  let tried = 0
  for (; tried < 6; tried++) {
    const x = await sold(w, e)
    await side("update payment_orders set created_at=now()-interval '1 day' where payment_id=$1", [x.pay])
    const [s, r] = await Promise.all([code(x.reg).then((k) => scan(w.owner, k)), cancel(x.pay, x.u)])
    assertEquals(Number(s.ok) + Number(r.ok === true), 1, JSON.stringify([s, r]))
  }
  assert(tried > 0)
  await side("update events set start_date=now()-interval '1 minute' where id=$1", [e])
  const late = await cancel(d.pay, d.u); assertEquals(late.error, "cancellation_closed"); assert(late.message.includes("has started"))
})

t("who may reschedule, and what can never be a new schedule", async () => {
  const w = await world(), e = await w.ev("published", 100000), viewer = await user(), stranger = await user(); await w.grant(viewer, ["events.view", "check_in.scan"], e)
  const before = await one("select start_date s from events where id=$1", [e])
  for (const u of [viewer, stranger]) await move(u, e, "5 hours", "8 hours").catch(() => {})
  assertEquals([await one("select start_date s from events where id=$1", [e]), await changes(e)], [before, 0])
  await denied(move(w.owner, e, "-1 hours", "8 hours"), "past"); await denied(move(w.owner, e, "5 hours", "4 hours"), "after start")
  await side("update events set start_date=now()-interval '1 hour' where id=$1", [e])
  await denied(as(w.owner, "update events set end_date=now()-interval '1 minute' where id=$1", [e]), "must be in the future") // would unlock the payout
  await side("update events set cancellation_requested_at=now(), start_date=now()+interval '2 days' where id=$1", [e])
  await denied(move(w.owner, e, "5 days", "6 days"), "cancellation decision")
  await side("update events set cancellation_requested_at=null, status='cancelling' where id=$1", [e]); await denied(move(w.owner, e, "5 days", "6 days"))
  await side("update events set status='published', start_date=now()-interval '3 days', end_date=now()-interval '2 days' where id=$1", [e]); await denied(move(w.owner, e, "5 days", "6 days"), "has ended")
  assertEquals(await changes(e), 0)
})

t("only a real change counts, moving back keeps the right, and the history is readable by the team only and never editable", async () => {
  const w = await world(), e = await w.ev("published", 0), g = await w.ticket(e), other = await user()
  await as(w.owner, "update events set title='Renamed', start_date=date_trunc('minute',start_date), end_date=date_trunc('minute',end_date) where id=$1", [e])
  assertEquals([await changes(e), (await one("select count(*) n from notifications where user_id=$1 and type='event_updated'", [g.u])).n], [0, 0])
  const was = await one("select start_date s, end_date e from events where id=$1", [e])
  await move(w.owner, e, "9 days", "10 days"); await as(w.owner, "update events set start_date=$2, end_date=$3 where id=$1", [e, was.s, was.e])
  const m = await terms(g.u, e); assertEquals([m.rescheduled, await changes(e)], [true, 2]); assert(m.previous_start !== m.start)
  await move(w.owner, e, "9 days", "10 days"); assertEquals(new Date((await terms(g.u, e)).previous_start).getTime(), was.s.getTime()) // what they booked
  const seen = async (u: string) => (await as(u, "select 1 from event_schedule_changes where event_id=$1", [e])).rows.length
  assertEquals([await seen(w.owner), await seen(other), await seen(g.u)], [3, 0, 0])
  await denied(as(w.owner, "insert into event_schedule_changes select * from event_schedule_changes"), "permission denied")
  await denied(q("update event_schedule_changes set new_start=now() where event_id=$1", [e])); await denied(q("delete from event_schedule_changes where event_id=$1", [e]))
  await denied(as(g.u, "select cancellation_terms($1)", [g.id]), "permission denied")
})

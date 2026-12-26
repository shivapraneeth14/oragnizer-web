// WAL 10: one bank transfer for several events, on a real Postgres.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"
type W = Awaited<ReturnType<typeof world>>
const utr = () => `UTR${crypto.randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`
const wallet = async (w: W) => (await one("select wallet_balance b from communities where id=$1", [w.c])).b
const admin = async () => { const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a]); return a }
const bank = (w: W) => q("insert into community_beneficiaries(community_id,account_holder,bank_account_number,bank_ifsc,label,is_active,cashfree_beneficiary_id) values ($1,'Owner','50100012345678','HDFC0001234','Main',true,$2)", [w.c, `b_${w.c}`])
const end = async (e: string) => {
  await side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 minute' where id=$1", [e])
  await q("insert into provider_settlements(razorpay_payment_id,settlement_id,settled_at,amount,fee) select razorpay_payment_id,'setl_test',now(),gross_amount,0 from payment_sales where event_id=$1 on conflict do nothing", [e])
}
async function sell(w: W, e: string) {
  const u = await user(); const hold = (await one("select reserve_ticket_capacity($1,$2,600) r", [e, u])).r
  const pay = (await one("insert into payments(registration_id,amount,status) values ($1,1,'pending') returning id", [hold.registration_id])).id
  const r = (await one("select prepare_payment_order($1,$2,$3,$4,$5,null,null,0,$6,now()+interval '1 hour') r", [pay, hold.registration_id, u, e, w.c, crypto.randomUUID().slice(0, 30)])).r
  assert(!r.error, JSON.stringify(r))
  const po = await one("select id, amount from payment_orders where payment_id=$1", [pay]); const rz = `order_${crypto.randomUUID()}`
  await q("update payment_orders set razorpay_order_id=$2, local_status='active' where id=$1", [po.id, rz]); await q("update payments set razorpay_order_id=$2 where id=$1", [pay, rz])
  assertEquals((await one("select confirm_payment_order($1,$2,$3,'INR',$4) r", [pay, rz, po.amount, `pay_${crypto.randomUUID()}`])).r.action, "confirmed")
  return { pay, u }
}
const refund = async (s: { pay: string; u: string }, due: number) => {
  assertEquals((await one("select customer_cancel_registration_and_claim_refund($1,$2) r", [s.pay, s.u])).r.ok, true)
  assert(!(await one("select complete_payment_refund($1,true,$2,'processed',$3) r", [s.pay, `rfnd_${crypto.randomUUID()}`, due])).r.error)
}
const pay = async (a: string, w: W, rows: unknown[], ref = utr()) => (await as(a, "select admin_record_combined_payout($1,$2,$3,'IMPS',null) r", [w.c, JSON.stringify(rows), ref], "aal2")).rows[0].r
const avail = async (e: string) => { const r = (await one("select compute_event_payout_availability($1,null) r", [e])).r; return [r.available_payable, r.locked_payouts, r.settled_payouts] }
const items = (w: W) => q("select id, event_id, amount, status, transfer_id from payout_items where community_id=$1 order by amount desc, created_at", [w.c])
const legs = (id: string) => q("select account_kind::text k, event_id, amount, entry_type from financial_journal where payout_id=$1 order by k desc", [id])
/** The example in final_ruels.md: event A 8,000 + event B 4,000 = one transfer of 12,000. A also had one refund. */
async function twoEvents() {
  const w = await world(); await bank(w); const a = await admin()
  const A = await w.ev("published", 400000), B = await w.ev("published", 200000)
  await sell(w, A); await sell(w, A); const gone = await sell(w, A); await sell(w, B); await sell(w, B)
  await refund(gone, 400000); assertEquals(await wallet(w), 1200000); await end(A); await end(B)
  return { w, a, A, B, rows: [{ event_id: A, amount: 800000 }, { event_id: B, amount: 400000 }] }
}

t("combined payout for two events: one transfer, two allocations, moved once when the owner confirms", async () => {
  const { w, a, A, B, rows } = await twoEvents(); const ref = utr()
  assertEquals([await avail(A), await avail(B)], [[800000, 0, 0], [400000, 0, 0]])
  const r = await pay(a, w, rows, ref); assertEquals([r.ok, r.allocations, r.status, r.uncommitted_balance], [true, 2, "pending_confirmation", 0])
  const tr = await q("select total_amount, status, utr from payout_transfers where community_id=$1", [w.c]); assertEquals(tr, [{ total_amount: 1200000, status: "pending_confirmation", utr: ref }])
  let it = await items(w); assertEquals(it.map((x) => [x.event_id, x.amount, x.status]), [[A, 800000, "pending_confirmation"], [B, 400000, "pending_confirmation"]]); assertEquals(it[0].transfer_id, it[1].transfer_id)
  // Waiting: reserved, nothing moved, nothing more to pay.
  assertEquals(await wallet(w), 1200000); assertEquals([await avail(A), await avail(B)], [[0, 800000, 0], [0, 400000, 0]])
  assertEquals((await legs(it[0].id)).length + (await legs(it[1].id)).length, 0); await denied(pay(a, w, [{ event_id: B, amount: 100 }]))
  // Confirmed five times at once.
  await Promise.allSettled(Array.from({ length: 5 }, (_, i) => as(w.owner, "select organizer_confirm_manual_payout($1) r", [it[i % 2].id])))
  it = await items(w); assertEquals(it.map((x) => x.status), ["success", "success"]); assertEquals(await wallet(w), 0)
  for (const x of it) assertEquals(await legs(x.id), [{ k: "organizer_wallet", event_id: x.event_id, amount: -x.amount, entry_type: "payout_settle" }, { k: "external", event_id: x.event_id, amount: x.amount, entry_type: "payout_settle" }])
  assertEquals((await one("select count(*) n, sum(amount) s, sum(amount) filter (where account_kind='external') x from financial_journal where payout_id in ($1,$2)", [it[0].id, it[1].id])), { n: 4, s: "0", x: "1200000" })
  assertEquals([await avail(A), await avail(B)], [[0, 0, 800000], [0, 0, 400000]]); await denied(pay(a, w, [{ event_id: A, amount: 100 }]))
  const audit = (await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r.three_way_wallet_reconciliation[0]
  assertEquals([audit.status, audit.stored_wallet_balance, audit.audit_ledger_balance, audit.primary_transaction_balance], ["CLEAN", 0, 0, 0])
})

t("combined payout: part of each event, then the rest in a second transfer", async () => {
  const { w, a, A, B } = await twoEvents()
  for (const [x, y, left] of [[500000, 100000, 600000], [300000, 300000, 0]]) {
    await pay(a, w, [{ event_id: A, amount: x }, { event_id: B, amount: y }])
    const p = (await items(w)).find((i) => i.status === "pending_confirmation")!
    await as(w.owner, "select organizer_confirm_manual_payout($1) r", [p.id]); assertEquals(await wallet(w), left)
  }
  assertEquals([await avail(A), await avail(B)], [[0, 0, 800000], [0, 0, 400000]]); assertEquals((await items(w)).length, 4)
})

t("combined payout refused as a whole: too much for one event, someone else's event, or the same reference", async () => {
  const { w, a, A, B, rows } = await twoEvents(); const o = await twoEvents()
  await denied(pay(a, w, [{ event_id: A, amount: 700000 }, { event_id: B, amount: 500000 }])) // total fits, B does not
  await denied(pay(a, w, [{ event_id: A, amount: 100000 }, { event_id: o.A, amount: 100000 }]))
  await denied(pay(a, w, [{ event_id: A, amount: 800000 }, { event_id: A, amount: 400000 }]))
  assertEquals((await items(w)).length, 0)
  const r = await Promise.allSettled([1, 2, 3, 4].map(() => pay(a, w, rows))); assertEquals(r.filter((x) => x.status === "fulfilled").length, 1); assertEquals((await items(w)).length, 2)
})

t("combined payout disputed, reissued with proof, confirmed: money moves once, both events", async () => {
  const { w, a, A, B, rows } = await twoEvents(); await pay(a, w, rows); const first = await items(w)
  await as(w.owner, "select organizer_dispute_manual_payout($1,$2) r", [first[1].id, "The money has not reached our account"])
  assertEquals((await items(w)).map((x) => x.status), ["disputed", "disputed"]); assertEquals([await avail(A), await avail(B)], [[0, 800000, 0], [0, 400000, 0]])
  const proof = { type: "bank_return_memo", reference: "RET-88213", description: "Bank memo shows the transfer was returned to us on Monday", attested: true }
  await as(a, "select admin_reissue_disputed_payout($1,$2,'NEFT',null,$3) r", [first[0].id, utr(), JSON.stringify(proof)], "aal2")
  const now = (await items(w)).filter((x) => x.status === "pending_confirmation"); assertEquals(now.map((x) => [x.event_id, x.amount]), [[A, 800000], [B, 400000]]); assertEquals(await wallet(w), 1200000)
  await as(w.owner, "select organizer_confirm_manual_payout($1) r", [now[1].id]); assertEquals(await wallet(w), 0)
  for (const x of first) assertEquals((await legs(x.id)).length, 0); for (const x of now) assertEquals((await legs(x.id)).length, 2)
})

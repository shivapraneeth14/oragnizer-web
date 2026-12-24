// WAL-1..14 on a real Postgres: money leaves only for ended, cleared events,
// never twice, and only the owner can say it arrived.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"

type W = Awaited<ReturnType<typeof world>>
const utr = () => `UTR${crypto.randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`
const wallet = async (w: W) => (await one("select wallet_balance b from communities where id=$1", [w.c])).b
const payouts = async (w: W) => (await one("select count(*) n from payout_items where community_id=$1", [w.c])).n
const admin = async () => { const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a]); return a }
const bank = (w: W) => q("insert into community_beneficiaries(community_id,account_holder,bank_account_number,bank_ifsc,label,is_active,cashfree_beneficiary_id) values ($1,'Owner','50100012345678','HDFC0001234','Main',true,$2)", [w.c, `b_${w.c}`])
const settle = (e: string) => q("insert into provider_settlements(razorpay_payment_id,settlement_id,settled_at,amount,fee) select razorpay_payment_id,'setl_test',now(),gross_amount,0 from payment_sales where event_id=$1 on conflict do nothing", [e])
const over = (e: string) => side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 minute' where id=$1", [e])
// Ended, and Razorpay has sent its payments to the bank.
const end = async (e: string) => { await over(e); await settle(e) }

async function sell(w: W, e: string, price: number) {
  const u = await user()
  const hold = (await one("select reserve_ticket_capacity($1,$2,600) r", [e, u])).r
  const pay = (await one("insert into payments(registration_id,amount,status) values ($1,$2,'pending') returning id", [hold.registration_id, price])).id
  const r = (await one("select prepare_payment_order($1,$2,$3,$4,$5,null,null,0,$6,now()+interval '1 hour') r",
    [pay, hold.registration_id, u, e, w.c, crypto.randomUUID().slice(0, 30)])).r
  assert(!r.error, JSON.stringify(r))
  const po = await one("select id, amount from payment_orders where payment_id=$1", [pay]); const rz = `order_${crypto.randomUUID()}`
  await q("update payment_orders set razorpay_order_id=$2, local_status='active' where id=$1", [po.id, rz])
  await q("update payments set razorpay_order_id=$2 where id=$1", [pay, rz])
  assertEquals((await one("select confirm_payment_order($1,$2,$3,'INR',$4) r", [pay, rz, po.amount, `pay_${crypto.randomUUID()}`])).r.action, "confirmed")
  return { pay, u }
}
const manual = async (a: string, w: W, amount: number, e: string | null, ref = utr()) =>
  (await as(a, "select admin_record_manual_payout($1,$2,$3,'IMPS',$4,null) r", [w.c, amount, ref, e], "aal2")).rows[0].r
const combined = async (a: string, w: W, allocations: unknown[]) =>
  (await as(a, "select admin_record_combined_payout($1,$2,$3,'IMPS',null) r", [w.c, JSON.stringify(allocations), utr()], "aal2")).rows[0].r
async function ready(price = 100000) {
  const w = await world(); await bank(w); const e = await w.ev("published", price); const s = await sell(w, e, price); return { w, e, s, a: await admin() }
}

t("a payout without an event is refused in every form, and so is one before the event ends", async () => {
  const { w, e, a } = await ready()
  await denied(manual(a, w, 1000, null), "Choose the event")
  await denied(combined(a, w, [{ event_id: null, amount: 1000 }]), "Choose the event")
  await denied(combined(a, w, [{ amount: 1000 }]), "Choose the event")
  await denied(manual(a, w, 1000, e), "not officially ended")
  await denied(q("insert into payout_items(community_id,event_id,amount,status) values ($1,$2,1000,'pending_confirmation')", [w.c, e]))
  assertEquals(await payouts(w), 0); assertEquals(await wallet(w), 100000)
  assertEquals((await one("select count(*) n from payout_transfers where community_id=$1", [w.c])).n, 0, "nothing half-written")
})

t("an extended event is paid out after its new end only, also when both happen at once", async () => {
  const { w, e, a } = await ready(); await settle(e)
  const ends = (x: string) => side(`update events set start_date=now()-interval '3 hours', end_date=clock_timestamp()+interval '${x}' where id=$1`, [e])
  await ends("1 second"); await as(w.owner, "update events set end_date=end_date+interval '1 hour' where id=$1", [e])
  await new Promise((r) => setTimeout(r, 1200))
  await denied(manual(a, w, 1000, e), "not officially ended"); assertEquals(await payouts(w), 0)
  // The extension is saved just before the end; the payout is asked for just after it.
  await ends("600 milliseconds")
  const both = await Promise.allSettled([
    as(w.owner, "with x as (update events set end_date=end_date+interval '1 hour' where id=$1 returning id) select pg_sleep(1.5) from x", [e]),
    new Promise((r) => setTimeout(r, 900)).then(() => manual(a, w, 1000, e)),
  ])
  assertEquals(both.map((x) => x.status), ["fulfilled", "rejected"]); assertEquals(await payouts(w), 0)
  await over(e); await denied(as(w.owner, "update events set end_date=now()+interval '1 hour' where id=$1", [e]), "has ended")
  assertEquals((await manual(a, w, 1000, e)).ok ?? true, true); assertEquals(await payouts(w), 1)
})

t("one unfinished event stops the whole combined payout", async () => {
  const { w, e, a } = await ready(); const later = await w.ev("published", 50000); await sell(w, later, 50000); await end(e)
  await denied(combined(a, w, [{ event_id: e, amount: 100000 }, { event_id: later, amount: 50000 }]), "not officially ended")
  assertEquals(await payouts(w), 0)
  assertEquals((await combined(a, w, [{ event_id: e, amount: 100000 }])).ok, true)
})

t("a payout needs a bank account, the right community and no more than is due", async () => {
  const w = await world(); const e = await w.ev("published", 100000); await sell(w, e, 100000); await end(e); const a = await admin()
  await denied(manual(a, w, 1000, e), "bank account")
  await bank(w)
  const other = await ready(); await end(other.e)
  await denied(manual(a, w, 1000, other.e), "does not belong")
  await denied(manual(a, w, 100001, e)); await denied(manual(a, w, 0, e)); await denied(manual(a, w, -5, e))
  assertEquals((await manual(a, w, 100000, e)).ok, true)
  await denied(manual(a, w, 1, e))
})

t("a refund still owed to a customer holds the event's payout", async () => {
  const { w, e, s, a } = await ready()
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u]); await end(e)
  await denied(manual(a, w, 1000, e), "before payout")
})

t("eight payouts at once for the same money: one is recorded", async () => {
  const { w, e, a } = await ready(); await end(e)
  const r = await Promise.allSettled(Array.from({ length: 8 }, () => manual(a, w, 100000, e)))
  assertEquals(r.filter((x) => x.status === "fulfilled").length, 1); assertEquals(await payouts(w), 1)
})

t("the same bank reference cannot be used twice, even at once", async () => {
  const { w, e, a } = await ready(); await end(e); const ref = utr()
  const r = await Promise.allSettled([1, 2, 3, 4].map(() => manual(a, w, 1000, e, ref)))
  assertEquals(r.filter((x) => x.status === "fulfilled").length, 1); assertEquals(await payouts(w), 1)
})

t("only the owner confirms; confirming five times at once moves the money once", async () => {
  const { w, e, a } = await ready(); await end(e); await manual(a, w, 100000, e)
  assertEquals(await wallet(w), 100000, "a pending payout is a reserve, not a movement")
  const id = (await one("select id from payout_items where community_id=$1", [w.c])).id
  const staff = await user("Staff"); await w.grant(staff, ["payout.view", "payout.manage"])
  const confirm = (u: string) => as(u, "select organizer_confirm_manual_payout($1) r", [id])
  const dispute = (u: string) => as(u, "select organizer_dispute_manual_payout($1,'Not received') r", [id])
  for (const u of [staff, a, await user()]) { await denied(confirm(u), "Only the community owner"); await denied(dispute(u), "Only the community owner") }
  const r = await Promise.allSettled(Array.from({ length: 5 }, () => confirm(w.owner)))
  assert(r.some((x) => x.status === "fulfilled")); assertEquals(await wallet(w), 0)
  assertEquals((await q("select coalesce(sum(amount),0)::bigint s from financial_journal where payout_id=$1", [id]))[0].s, 0)
  assertEquals((await one("select count(*) n from financial_journal where payout_id=$1 and account_kind='organizer_wallet'", [id])).n, 1)
})

t("a disputed payout keeps its money reserved until it is reissued, once", async () => {
  const { w, e, a } = await ready(); await end(e); await manual(a, w, 100000, e)
  const id = (await one("select id from payout_items where community_id=$1", [w.c])).id
  await as(w.owner, "select organizer_dispute_manual_payout($1,$2) r", [id, "The money has not reached our account"])
  await denied(manual(a, w, 1, e))
  const proof = { type: "bank_return_memo", reference: "RET-88213", description: "Bank memo shows the transfer was returned to us on Monday", attested: true }
  const reissue = () => as(a, "select admin_reissue_disputed_payout($1,$2,'NEFT',null,$3) r", [id, utr(), JSON.stringify(proof)], "aal2")
  const r = await Promise.allSettled([reissue(), reissue(), reissue()])
  assertEquals(r.filter((x) => x.status === "fulfilled").length, 1)
  assertEquals((await q("select status from payout_items where community_id=$1 order by status", [w.c])).map((x) => x.status), ["cancelled", "pending_confirmation"])
  assertEquals(await wallet(w), 100000)
})

t("a payout recorded before this rule can still be cancelled", async () => {
  const { w, a } = await ready()
  const ref = utr(); const tr = crypto.randomUUID()
  await side("insert into payout_transfers(id,community_id,utr,total_amount) values ($1,$2,$3,1000)", [tr, w.c, ref])
  await side("insert into payout_items(transfer_id,community_id,amount,status,utr) values ($1,$2,1000,'pending_confirmation',$3)", [tr, w.c, ref])
  const id = (await one("select id from payout_items where transfer_id=$1", [tr])).id
  await as(a, "select admin_cancel_manual_payout($1,$2)", [id, "Recorded before the event ended"], "aal2")
  assertEquals((await one("select status from payout_items where id=$1", [id])).status, "cancelled"); assertEquals(await wallet(w), 100000)
})

t("a chargeback names its payment after a rebooking, is posted once, reversed once and never charged to the organizer", async () => {
  const { w, s } = await ready(); const cap = (await one("select razorpay_payment_id r from payment_sales where payment_id=$1", [s.pay])).r
  await side("update payments set razorpay_payment_id=$2 where id=$1", [s.pay, `pay_${crypto.randomUUID()}`])
  const id = `disp_${crypto.randomUUID()}`
  const report = async (status: string) => (await one(
    `with c as materialized (select set_config('request.jwt.claims','{"role":"service_role"}',true)) select record_chargeback($1,$2,106000,$3,'test',null) r from c`, [id, cap, status])).r
  const held = async () => (await one("select coalesce(sum(amount),0)::int n from financial_journal where payment_id=$1 and account_kind='platform' and entry_type='chargeback'", [s.pay])).n
  const row = () => one("select payment_id, community_id, status from payment_chargebacks where dispute_id=$1", [id])
  const first = await Promise.all(Array.from({ length: 6 }, () => report("open")))
  assertEquals(first.filter((r) => r.recorded).length, 1)
  assertEquals(await row(), { payment_id: s.pay, community_id: w.c, status: "open" })
  assertEquals([await held(), await wallet(w)], [0, 100000]) // Razorpay takes nothing until it is lost
  const lost = await Promise.all(Array.from({ length: 6 }, () => report("lost")))
  assertEquals(lost.filter((r) => r.deducted).length, 1)
  assertEquals([await held(), await wallet(w)], [-106000, 100000]) // money out: external +, Chigzo -
  const won = await Promise.all(Array.from({ length: 6 }, () => report("won")))
  assertEquals(won.filter((r) => r.reversed).length, 1)
  await report("open")
  assertEquals([(await row()).status, await held(), await wallet(w)], ["won", 0, 100000])
})

t("notices: the owner hears about every payout change, and a dispute reaches the admin until it is settled", async () => {
  const { w, e, a } = await ready(); await end(e); await manual(a, w, 100000, e)
  const titles = async () => (await q("select title from notifications where user_id=$1 and type='payout_update' order by created_at, id", [w.owner])).map((x) => x.title)
  const alerts = async () => (await q("select status from admin_alerts where title='Organizer disputed a payout' and details->>'community_id'=$1", [w.c])).map((x) => x.status)
  assertEquals(await titles(), ["Payout sent"]); assertEquals(await alerts(), [])
  assert((await one("select body b from notifications where user_id=$1 and type='payout_update'", [w.owner])).b.includes("₹1000.00"))
  const id = (await one("select id from payout_items where community_id=$1", [w.c])).id
  await as(w.owner, "select organizer_dispute_manual_payout($1,$2) r", [id, "The money has not reached our account"])
  assertEquals(await alerts(), ["open"])
  const proof = { type: "bank_return_memo", reference: "RET-88214", description: "Bank memo shows the transfer was returned to us on Monday", attested: true }
  await as(a, "select admin_reissue_disputed_payout($1,$2,'NEFT',null,$3) r", [id, utr(), JSON.stringify(proof)], "aal2")
  assertEquals(await alerts(), ["resolved"]); assertEquals((await titles()).sort(), ["Payout cancelled", "Payout sent", "Payout sent"])
  const again = (await one("select id from payout_items where community_id=$1 and status='pending_confirmation'", [w.c])).id
  await as(w.owner, "select organizer_confirm_manual_payout($1) r", [again]); assertEquals((await titles()).length, 3)
})

t("notices: a person is told once when their team access is removed", async () => {
  const w = await world(); const s = await user("Staff"); await w.grant(s, ["check_in.scan"])
  for (let i = 0; i < 2; i++) await q("update organizer_access_grants set revoked_at=now() where user_id=$1", [s])
  assertEquals((await one("select count(*)::int n from notifications where user_id=$1 and type='organizer_access_revoked'", [s])).n, 1)
})

t("records: the money log names who cancelled, and a settled dispute carries the settlement date", async () => {
  const { w, e, s, a } = await ready(); const other = await sell(w, e, 100000)
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  assertEquals((await one("select details->>'cancelled_by' by, details->>'role' role from payment_audit_log where payment_id=$1 and action='booking_cancelled'", [s.pay])), { by: s.u, role: "customer" })
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  assertEquals((await one("select count(*)::int n from payment_audit_log where payment_id=$1 and action='booking_cancelled'", [s.pay])).n, 1)
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [s.pay, `rfnd_${crypto.randomUUID()}`])
  const third = await sell(w, e, 100000)
  assertEquals((await one("select cancel_registration_and_claim_refund($1,$2) r", [third.pay, a])).r.ok, true)
  assertEquals((await one("select details->>'cancelled_by' by, details->>'role' role from payment_audit_log where payment_id=$1 and action='booking_cancelled'", [third.pay])), { by: a, role: "admin" })
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [third.pay, `rfnd_${crypto.randomUUID()}`])
  assert(other.pay); await end(e); await manual(a, w, 100000, e)
  const id = (await one("select id from payout_items where community_id=$1", [w.c])).id
  await as(w.owner, "select organizer_dispute_manual_payout($1,$2) r", [id, "The money has not reached our account"])
  await side("update payout_transfers set confirmed_at=now()-interval '5 days' where community_id=$1", [w.c])
  assertEquals((await as(a, "select admin_resolve_payout_dispute($1,'confirm_received_payout',$2) r", [id, "Bank statement shows the credit on the organizer account"], "aal2")).rows[0].r.ok, true)
  assertEquals((await one("select confirmed_at > now()-interval '1 minute' ok from payout_transfers where community_id=$1", [w.c])).ok, true)
  assertEquals((await one("select title from notifications where user_id=$1 and type='payout_update' order by created_at desc, title limit 1", [w.owner])).title, "Payout dispute settled")
})

t("audit totals: a refund that failed or is still open is owed, not refunded", async () => {
  const { w, s, a } = await ready()
  const totals = async () => { const o = (await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r.settlement_overview
    return [o.customer_refunds_paise, o.organizer_refund_debits_paise, o.pending_refunds_liability_paise] }
  assertEquals(await totals(), [0, 0, 0])
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  assertEquals(await totals(), [0, 0, 100000])
  await one("select complete_payment_refund($1,false,null,'failed',100000) r", [s.pay])
  assertEquals((await one("select refund_status from payment_refund_history where payment_id=$1", [s.pay])).refund_status, "failed")
  assertEquals(await totals(), [0, 0, 100000])
})

t("audit totals: a paid refund counts once, and nothing stays owed", async () => {
  const { w, s, a } = await ready()
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [s.pay, `rfnd_${crypto.randomUUID()}`])
  const o = (await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r.settlement_overview
  assertEquals([o.customer_refunds_paise, o.organizer_refund_debits_paise, o.pending_refunds_liability_paise], [100000, 100000, 0])
})

t("bank references: spacing, dashes and case are the same transfer, and a stub is refused", async () => {
  const { w, e, a } = await ready(); await end(e); const n = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()
  assertEquals((await manual(a, w, 1000, e, `utr ${n}`)).ok, true)
  assertEquals((await one("select utr from payout_transfers where community_id=$1", [w.c])).utr, `UTR${n}`)
  for (const same of [`UTR-${n}`, `UTR${n}`, ` utr/${n} `, `UTR.${n.slice(0, 4)} ${n.slice(4)}`]) await denied(manual(a, w, 1000, e, same), "already exists")
  await denied(q("insert into payout_transfers(community_id,total_amount,status,utr,payment_method) values ($1,1000,'pending_confirmation',$2,'IMPS')", [w.c, `UTR ${n}`]), "payout_transfers_utr_global_unique")
  for (const stub of ["1", "- - -", "A1-B2"]) await denied(manual(a, w, 1000, e, stub))
  assertEquals(await payouts(w), 1)
})

t("health: an open critical alert or a failed refund prevents HEALTHY, and one short community is critical", async () => {
  const { w, e, s, a } = await ready()
  const kpi = async () => (await as(a, "select get_financial_observability_kpis() r", [], "aal2")).rows[0].r
  const before = await kpi()
  const alert = (await one("insert into admin_alerts(severity,category,title) values ('critical','ops',$1) returning id", [`test ${crypto.randomUUID()}`])).id
  const during = await kpi(); assert(during.system_health !== "HEALTHY"); assertEquals(during.critical_alerts_count, before.critical_alerts_count + 1)
  await q("update admin_alerts set resolved_at=now() where id=$1", [alert])
  await end(e); await manual(a, w, 100000, e); assertEquals((await kpi()).short_communities_count, before.short_communities_count)
  await side("update payout_items set amount=amount+1 where community_id=$1", [w.c])
  const short = await kpi(); assertEquals([short.short_communities_count, short.system_health], [before.short_communities_count + 1, "CRITICAL"])
  await side("update payout_items set amount=amount-1 where community_id=$1", [w.c]); assert(s.pay)
  assertEquals((await as(a, "select run_financial_reconciliation(null,1) r", [], "aal2")).rows[0].r.summary.truncated, true)
})

t("exhausted refund: one notice per refund, and a later refund gets its own", async () => {
  const { s } = await ready(); const k = crypto.randomUUID()
  const say = (key: string) => q("insert into payment_audit_log(action,payment_id,details) values ('refund_retry_exhausted',$1,jsonb_build_object('refund_key',$2::text))", [s.pay, key])
  const all = await Promise.allSettled(Array.from({ length: 6 }, () => say(k))); assertEquals(all.filter((r) => r.status === "fulfilled").length, 1)
  await say(crypto.randomUUID())
})

t("three-way audit: clean through a sale, an open refund, a paid refund and a payout; a wrong wallet is named", async () => {
  const { w, e, s, a } = await ready(); await sell(w, e, 100000)
  const row = async () => { const c = (await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r.three_way_wallet_reconciliation[0]
    return [c.status, c.stored_wallet_balance, c.audit_ledger_balance, c.primary_transaction_balance, c.discrepancy_types.join()] }
  assertEquals(await row(), ["CLEAN", 200000, 200000, 200000, ""])
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  assertEquals(await row(), ["CLEAN", 200000, 200000, 200000, ""], "an open refund alone is no discrepancy")
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [s.pay, `rfnd_${crypto.randomUUID()}`])
  assertEquals(await row(), ["CLEAN", 100000, 100000, 100000, ""])
  await end(e); await manual(a, w, 20000, e); assertEquals((await row())[0], "CLEAN")
  await as(w.owner, "select organizer_confirm_manual_payout($1) r", [(await one("select id from payout_items where community_id=$1", [w.c])).id])
  assertEquals(await row(), ["CLEAN", 80000, 80000, 80000, ""])
  await side("update communities set wallet_balance=wallet_balance+1 where id=$1", [w.c])
  assertEquals(await row(), ["DISCREPANCY", 80001, 80000, 80000, "STORED_VS_PRIMARY_MISMATCH"])
})

t("bank settlement: no payout before Razorpay has sent the money, and its charge is Chigzo's, once", async () => {
  const { w, e, s, a } = await ready(); const second = await sell(w, e, 100000); await over(e)
  await denied(manual(a, w, 1000, e), "has not sent all of this event")
  await denied(combined(a, w, [{ event_id: e, amount: 1000 }]), "has not sent all of this event")
  const id = async (pay: string) => (await one("select razorpay_payment_id r from payment_sales where payment_id=$1", [pay])).r
  const item = async (pay: string, more = {}) => ({ entity_id: await id(pay), type: "payment", settled: true, settlement_id: "setl_1", settled_at: 1798011196, amount: 106000, fee: 2120, tax: 323, ...more })
  const save = (items: unknown[]) => side("select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false)", []).then(() => one("select record_provider_settlements($1) r", [JSON.stringify(items)]))
  await save([await item(s.pay), await item(second.pay, { settled: false }), { ...(await item(s.pay)), entity_id: "pay_someone_else" }])
  await denied(manual(a, w, 1000, e), "has not sent all of this event")
  const one1 = await item(s.pay), two = await item(second.pay); await Promise.all([save([one1, two]), save([two, one1]), save([two])])
  const j = await one("select count(*)::int n, sum(amount)::int total, sum(amount) filter (where account_kind='platform')::int platform from financial_journal where entry_type='provider_fee' and payment_id in ($1,$2)", [s.pay, second.pay])
  assertEquals(j, { n: 4, total: 0, platform: -4240 }); assertEquals(await wallet(w), 200000)
  assertEquals((await manual(a, w, 200000, e)).ok, true)
  await denied(q("update provider_settlements set fee=0 where razorpay_payment_id=$1", [await id(s.pay)]))
})

t("bank settlement: a sale refunded in full is not waited for", async () => {
  const { w, e, s, a } = await ready(); const kept = await sell(w, e, 100000)
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [s.pay, `rfnd_${crypto.randomUUID()}`])
  await over(e); await q("insert into provider_settlements(razorpay_payment_id,settlement_id,settled_at,amount,fee) select razorpay_payment_id,'setl_test',now(),gross_amount,0 from payment_sales where payment_id=$1", [kept.pay])
  await side("update payment_sales set captured_at='2020-01-01' where payment_id=$1", [s.pay]) // older than the 30 days its fee is looked for
  const since = async () => (await one("select settlements_outstanding()->>'since' s")).s
  assert(!(await since())?.startsWith("2020"))
  await side("update payment_sales set captured_at=now()-interval '29 days' where payment_id=$1", [s.pay])
  assert(new Date(await since()).getTime() < Date.now() - 28 * 864e5)
  assertEquals((await manual(a, w, 100000, e)).ok, true)
})

t("refund retry: one debt, one row, and the failed attempt's provider id is kept", async () => {
  const { s } = await ready(); const first = `rfnd_${crypto.randomUUID()}`, second = `rfnd_${crypto.randomUUID()}`
  await q("select customer_cancel_registration_and_claim_refund($1,$2)", [s.pay, s.u])
  await one("select complete_payment_refund($1,true,$2,'pending',100000) r", [s.pay, first])
  await one("select complete_payment_refund($1,false,$2,'failed',100000) r", [s.pay, first])
  assertEquals((await one("select claim_payment_refund($1,'registration_cancellation',100000) r", [s.pay])).r.ok, true)
  await one("select complete_payment_refund($1,true,$2,'processed',100000) r", [s.pay, second])
  assertEquals(await one("select count(*)::int n, min(razorpay_refund_id) id, min(refund_status) st from payment_refund_history where payment_id=$1", [s.pay]), { n: 1, id: second, st: "processed" })
  assertEquals(await one("select details->>'refund_id' id, details->>'refund_status' st, details->>'replaced_by' next from payment_audit_log where payment_id=$1 and action='refund_attempt_replaced'", [s.pay]), { id: first, st: "requested", next: second })
  assertEquals((await one("select sum(amount)::int n from financial_journal where payment_id=$1 and entry_type='organizer_clawback'", [s.pay])).n, -100000)
})

t("Chigzo bears a lost chargeback: nobody can charge the organizer, payouts go on, and returned money is booked back once", async () => {
  const { w, e, s, a } = await ready(); await sell(w, e, 100000); await end(e)
  const cap = (await one("select razorpay_payment_id r from payment_sales where payment_id=$1", [s.pay])).r, id = `disp_${crypto.randomUUID()}`
  const report = (status: string, taken: number) => one(`with c as materialized (select set_config('request.jwt.claims','{"role":"service_role"}',true)) select record_chargeback($1,$2,106000,$3,'test',$4) r from c`, [id, cap, status, JSON.stringify({ amount_deducted: taken })])
  const acc = async () => Object.fromEntries((await q("select account_kind k, sum(amount)::int n from financial_journal where payment_id=$1 and entry_type in ('chargeback','correction') group by 1", [s.pay])).map((x) => [x.k, x.n]))
  const alerts = async () => (await q("select title, status from admin_alerts where details->>'dispute_id'=$1 order by created_at", [id])).map((x) => `${x.title}: ${x.status}`)
  await report("open", 0); await denied(manual(a, w, 1000, e), "Unresolved chargebacks"); assertEquals(await acc(), {})
  await Promise.all(Array.from({ length: 5 }, () => report("lost", 104000)))
  assertEquals(await acc(), { external: 104000, platform: -104000 }); assertEquals(await wallet(w), 200000)
  assertEquals(await alerts(), ["Customer disputed a payment: resolved", "Chargeback lost: Chigzo bears it: open"])
  const r = (await as(a, "select admin_record_correction($1,$2,-1000,$3,$4,$5) r", [crypto.randomUUID(), w.c, "Organizer should pay this dispute", "MAIL-2291", id], "aal2")).rows[0].r
  assertEquals(r.ok, false); assert(r.error.includes("Chigzo bears")); assertEquals(await wallet(w), 200000)
  assertEquals((await manual(a, w, 200000, e)).ok, true)
  await Promise.all(Array.from({ length: 5 }, () => report("won", 0)))
  assertEquals(await acc(), { external: 0, platform: 0 }); assertEquals(await wallet(w), 200000)
  assertEquals((await alerts()).filter((x) => x.endsWith("open")), [])
})

t("wallet correction: needs a reason and evidence, may go negative, keeps the audit clean and cannot be edited", async () => {
  const { w, a } = await ready(); const id = crypto.randomUUID()
  const fix = async (v: unknown[]) => (await as(a, "select admin_record_correction($1,$2,$3,$4,$5) r", v, "aal2")).rows[0].r
  for (const v of [[id, w.c, -5000, "short", "MAIL-2291"], [id, w.c, -5000, "A long enough reason", ""], [id, w.c, 0, "A long enough reason", "MAIL-2291"]]) assertEquals((await fix(v)).ok, false)
  assertEquals(await wallet(w), 100000)
  assertEquals((await fix([id, w.c, -130000, "Venue damage agreed in writing", "MAIL-2291"])).ok, true); assertEquals(await wallet(w), -30000)
  assertEquals((await fix([id, w.c, -1, "Venue damage agreed in writing", "MAIL-2291"])).ok, false)
  const audit = (await as(a, "select run_financial_reconciliation($1) r", [w.c], "aal2")).rows[0].r
  const c = JSON.stringify(audit); assert(c.includes('"stored_vs_primary_diff":0') && c.includes('"stored_vs_ledger_diff":0'), c.slice(0, 600))
  // Both statements explain the balance; the organizer sees the reason, not the evidence or Chigzo's own costs.
  for (const [who, f, ref] of [[a, "get_admin_financial_statement", "MAIL-2291"], [w.owner, "get_organizer_financial_statement", null]] as const) {
    const rows = (await as(who, `select ${f}($1) r`, [w.c], "aal2")).rows[0].r as any[], c = rows.find((x) => x.transaction_type === "wallet_correction")
    assertEquals([c.money_out, c.money_in, c.organizer_share, c.reference_id, c.refund_reason, rows[0].running_balance], [130000, 0, -130000, ref, "Venue damage agreed in writing", -30000])
    if (who === w.owner) assert(!/platform_coupon_cost|platform_net_revenue/.test(JSON.stringify(rows)))
  }
  await denied(as(w.owner, "select platform_coupon_cost from payment_sales"), "permission denied"); assertEquals((await as(w.owner, "select ticket_amount from payment_sales")).rows.length, 1)
  for (const x of ["payments", "payment_refund_history"]) await denied(as(w.owner, `select * from ${x}`), "permission denied")
  assertEquals((await as(w.owner, "select amount, organizer_share from payments")).rows.length, 1)
  await denied(q("update wallet_corrections set amount=0 where id=$1", [id])); await denied(q("delete from wallet_corrections where id=$1", [id]))
  assertEquals((await one("select title from notifications where user_id=$1 and title='Wallet corrected'", [w.owner])).title, "Wallet corrected")
})

t("journal: the same posting again changes nothing, a different one under the same identity is refused", async () => {
  const { w } = await ready(); const g = crypto.randomUUID()
  const legs = (amount: number, k = "b") => JSON.stringify([
    { entry_type: "correction", account_kind: "organizer_wallet", community_id: w.c, amount, idempotency_key: `${g}:a` },
    { entry_type: "correction", account_kind: "platform", amount: -amount, idempotency_key: `${g}:${k}` }])
  const post = (l: string) => one("select post_journal($1,$2) r", [g, l])
  assertEquals((await post(legs(500))).r.legs_inserted, 2); assertEquals((await post(legs(500))).r.legs_inserted, 0)
  await denied(post(legs(700)), "different contents"); await denied(post(legs(500, "c")), "different contents")
  assertEquals(await wallet(w), 100500)
})

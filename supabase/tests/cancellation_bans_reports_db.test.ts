// REF-2 / TIX-15 cancellation approval, FEAT-6..13 bans and reports, on a real Postgres.
// Run like rbac_tix_db.test.ts (CHECKOUT_TEST_DB_URL must be a throwaway local database).
import { assert, assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"

const admin = async () => { const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a]); return a }
const ask = async (u: string, e: string, why: string | null = "Venue flooded") => (await one("select request_event_cancellation($1,$2,$3) r", [u, e, why])).r
const decide = async (a: string, id: string, ok: boolean, note: string | null = null) =>
  (await as(a, "select decide_event_cancellation($1,$2,$3) r", [id, ok, note], "aal2")).rows[0].r
const ev = async (e: string) => await one("select status, cancellation_requested_at is not null paused from events where id=$1", [e])

t("cancellation: only permitted people may ask, once, for a live published event", async () => {
  const w = await world(); const e = await w.ev(); const s = await user("Staff")
  await w.grant(s, ["events.edit"], e)
  assertEquals((await ask(s, e)).code, 403)
  assertEquals((await ask(await user(), e)).code, 403)
  assertEquals((await ask(w.owner, await w.ev("draft"))).code, 400)
  await denied(as(w.owner, "select request_event_cancellation($1,$2,null)", [w.owner, e]), "permission denied")
  await denied(as(w.owner, "update events set cancellation_requested_at=now() where id=$1", [e]), "permission denied")
  await denied(as(w.owner, "insert into event_cancellation_requests(event_id,community_id) values ($1,$2)", [e, w.c]), "permission denied")
  // Ten simultaneous requests make one.
  const all = await Promise.all(Array.from({ length: 10 }, () => ask(w.owner, e)))
  assertEquals(new Set(all.map((r) => r.request_id)).size, 1)
  assertEquals((await one("select count(*)::int n from admin_alerts where details->>'event_id'=$1 and status='open'", [e])).n, 1)
  const past = await w.ev(); await side("update events set start_date=now()-interval '2 days', end_date=now()-interval '1 day' where id=$1", [past])
  assertEquals((await ask(w.owner, past)).code, 400)
})

t("cancellation: pending stops new sales but keeps tickets; rejection restores sales", async () => {
  const w = await world(); const e = await w.ev(); const paid = await w.ev("published", 50000); const a = await admin()
  const tk = await w.ticket(e)
  const r = await ask(w.owner, e); const rp = await ask(w.owner, paid); const buyer = await user()
  assertEquals((await one("select register_free_event($1,$2) r", [e, buyer])).r.error, "sales_paused")
  assertEquals((await one("select reserve_ticket_capacity($1,$2) r", [paid, buyer])).r.error, "sales_paused")
  assertEquals((await one("select status from registrations where id=$1", [tk.id])).status, "confirmed")
  assertEquals(await ev(e), { status: "published", paused: true })
  assert((await decide(a, r.request_id, false)).error, "a decline needs a reason")
  assertEquals((await decide(a, r.request_id, false, "Event can still run")).status, "rejected")
  assertEquals(await ev(e), { status: "published", paused: false })
  assertEquals((await one("select register_free_event($1,$2) r", [e, buyer])).r.ok, true)
  assertEquals((await one("select count(*)::int n from notifications where user_id=$1 and type='event_cancellation_rejected'", [w.owner])).n, 1)
  assertEquals((await one("select status from admin_alerts where details->>'request_id'=$1", [r.request_id])).status, "resolved")
  assert((await ask(w.owner, e)).request_id !== r.request_id, "may ask again after a decline")
  await decide(a, rp.request_id, false, "no")
})

t("cancellation: nobody but an admin decides, and one decision wins", async () => {
  const w = await world(); const e = await w.ev(); const a = await admin(); const tk = await w.ticket(e); await w.ticket(e, "attended")
  const r = await ask(w.owner, e)
  await denied(as(w.owner, "select decide_event_cancellation($1,true)", [r.request_id]), "Admin access")
  assertEquals((await one("select cancel_event_and_enqueue_refunds($1,$2) r", [e, w.owner])).r.code, 403)
  assertEquals((await one("select cancel_event_and_enqueue_refunds($1,$2) r", [e, a])).r.code, 403, "not even the service path with a borrowed admin id")
  const res = await Promise.all([decide(a, r.request_id, true), decide(a, r.request_id, false, "x"), decide(a, r.request_id, true)])
  assertEquals(res.filter((x: { [k: string]: unknown }) => x.ok).length, 1)
  const st = (await one("select status from event_cancellation_requests where id=$1", [r.request_id])).status
  const reg = (await one("select status from registrations where id=$1", [tk.id])).status
  assertEquals(reg, st === "approved" ? "cancelled" : "confirmed")
  assertEquals((await one("select count(*)::int n from event_cancellation_jobs where event_id=$1", [e])).n, st === "approved" ? 1 : 0)
})

t("cancellation: approval cancels unused tickets, keeps attended ones", async () => {
  const w = await world(); const e = await w.ev(); const a = await admin(); const tk = await w.ticket(e); const at = await w.ticket(e, "attended")
  assertEquals((await decide(a, (await ask(w.owner, e)).request_id, true)).status, "approved")
  assertEquals((await one("select status from registrations where id=$1", [tk.id])).status, "cancelled")
  assertEquals((await one("select status from registrations where id=$1", [at.id])).status, "attended")
  assertEquals(await ev(e), { status: "cancelled", paused: false })
  assertEquals((await ask(w.owner, e)).code, 409)
})

t("cancellation: an undecided request lapses when the event ends", async () => {
  const w = await world(); const [e, f] = [await w.ev(), await w.ev()]; const a = await admin()
  const [r, r2] = [await ask(w.owner, e), await ask(w.owner, f)]
  await side("update events set start_date=now()-interval '2 days', end_date=now()-interval '1 minute' where id = any($1)", [[e, f]])
  assertEquals((await decide(a, r.request_id, true)).status, "lapsed")
  await q("select lapse_ended_cancellation_requests()")
  for (const x of [r, r2]) assertEquals((await one("select status from event_cancellation_requests where id=$1", [x.request_id])).status, "lapsed")
  assertEquals(await ev(f), { status: "published", paused: false })
})

const talk = async () => {
  const w = await world(); const e = await w.ev(); await q("update events set discussion_enabled=true where id=$1", [e])
  const join = (u: string) => as(u, "insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER')", [w.c, u])
  const post = async (u: string, x = "hello", on = e) => (await as(u, "insert into event_messages(event_id,user_id,content) values ($1,$2,$3) returning id", [on, u, x])).rows[0].id
  return { ...w, e, join, post }
}

t("discussion: a ticket holder may post without membership and loses it with the ticket", async () => {
  const w = await talk(); const tk = await w.ticket(w.e); await w.post(tk.u)
  await denied(w.post((await w.ticket(w.e, "pending")).u), "row-level security")
  await side("update registrations set status='cancelled' where id=$1", [tk.id]); await denied(w.post(tk.u), "row-level security")
  await w.join(tk.u); await w.post(tk.u)
})

t("discussion: a community ban removes membership, blocks rejoin, posting and editing, and expires", async () => {
  const w = await talk(); const x = await user("Member"); await w.join(x); const m = await w.post(x); const tk = await one("insert into registrations(event_id,user_id,status,qr_code) values ($1,$2,'confirmed',$3) returning id", [w.e, x, crypto.randomUUID()])
  await denied(as(x, "select restrict_from_discussion($1,$2)", [w.e, w.owner]), "not allowed")
  await denied(as(w.owner, "select restrict_from_discussion($1,$2,'1y')", [w.e, x]), "Choose")
  const b = (await as(w.owner, "select restrict_from_discussion($1,$2,'24h','Spam') r", [w.e, x])).rows[0].r
  assertEquals(b.scope, "community")
  assertEquals((await one("select count(*)::int n from community_members where community_id=$1 and user_id=$2", [w.c, x])).n, 0)
  await denied(w.join(x), "row-level security"); await denied(w.post(x), "row-level security")
  assertEquals((await as(x, "update event_messages set content='edited' where id=$1", [m])).rowCount, 0)
  assertEquals((await as(x, "select id from event_messages where event_id=$1", [w.e])).rowCount, 1, "can still read")
  const st = (await as(x, "select get_my_discussion_status($1) r", [w.e])).rows[0].r
  assertEquals([st.can_post, st.ban.scope, st.ban.reason], [false, "community", "Spam"])
  assertEquals((await as(x, "delete from event_messages where id=$1", [m])).rowCount, 1, "may remove own content")
  assertEquals((await one("select status from registrations where id=$1", [tk.id])).status, "confirmed", "ticket untouched")
  await denied(as(x, "select lift_discussion_ban($1)", [b.ban_id]), "not allowed")
  const other = await talk(); await other.join(x); await other.post(x)
  await side("update discussion_bans set created_at=now()-interval '25 hours', expires_at=now()-interval '1 hour' where id=$1", [b.ban_id])
  assertEquals((await one("select count(*)::int n from community_members where community_id=$1 and user_id=$2", [w.c, x])).n, 0, "rejoining is manual")
  await w.join(x); await w.post(x)
})

t("discussion: an event-only moderator bans for that event only; lifting restores posting", async () => {
  const w = await talk(); const f = await w.ev(); await q("update events set discussion_enabled=true where id=$1", [f])
  const mod = await user("Mod"); await w.grant(mod, ["discussions.moderate"], w.e); const x = await user(); await w.join(x)
  const b = (await as(mod, "select restrict_from_discussion($1,$2,'indefinite') r", [w.e, x])).rows[0].r
  assertEquals([b.scope, b.expires_at], ["event", null])
  await denied(w.post(x), "row-level security"); await w.post(x, "elsewhere", f)
  await denied(as(mod, "select restrict_from_discussion($1,$2)", [f, x]), "not allowed")
  await as(mod, "select lift_discussion_ban($1)", [b.ban_id]); await w.post(x)
  await denied(as(mod, "insert into discussion_bans(community_id,user_id,duration) values ($1,$2,'indefinite')", [w.c, x]), "permission denied")
})

const report = (u: string, type: string, id: string) => as(u, "insert into content_reports(reporter_id,target_type,target_id,reason) values ($1,$2,$3,'Abuse') returning id", [u, type, id])

t("reports: evidence is taken by the server and survives removal; reports on one thing are decided together", async () => {
  const w = await talk(); const a = await admin(); const x = await user("Bad"); await w.join(x); const m = await w.post(x, "nasty words")
  const [r1, r2] = [await user(), await user()]
  const id = (await report(r1, "event_message", m)).rows[0].id; await report(r2, "event_message", m)
  await denied(report(r1, "event_message", m), "duplicate key")
  await denied(as(r1, "insert into content_reports(reporter_id,target_type,target_id,reason,status) values ($1,'event',$2,'x','dismissed')", [r1, w.e]), "permission denied")
  await denied(report(r1, "event", crypto.randomUUID()), "no longer exists"); await denied(report(x, "event_message", m), "yourself")
  assertEquals((await as(x, "select id from content_reports")).rowCount, 0, "the reported person never sees reports")
  await denied(as(a, "update content_reports set status='dismissed' where id=$1", [id], "aal2"), "permission denied")
  await denied(as(r1, "select admin_moderate_report($1,'dismiss')", [id]), "Admin access")
  assertEquals((await as(a, "select admin_moderate_report($1,'remove_message') r", [id], "aal2")).rows[0].r, { ok: true, reports: 2 })
  assertEquals((await one("select count(*)::int n from event_messages where id=$1", [m])).n, 0)
  const row = await one("select status, resolution_action, evidence->>'text' txt, target_user_id from content_reports where id=$1", [id])
  assertEquals(row, { status: "actioned", resolution_action: "remove_message", txt: "nasty words", target_user_id: x })
  assert((await as(a, "select admin_moderate_report($1,'dismiss') r", [id], "aal2")).rows[0].r.error)
  assertEquals((await one("select count(*)::int n from notifications where type='report_reviewed' and user_id = any($1)", [[r1, r2]])).n, 2)
})

t("reports: warn, restrict, and reporting the same target again later", async () => {
  const w = await talk(); const a = await admin(); const x = await user("Bad"); await w.join(x); const m = await w.post(x); const r = await user()
  const act = async (id: string, action: string, note: string | null) => (await as(a, "select admin_moderate_report($1,$2,$3) r", [id, action, note], "aal2")).rows[0].r
  let id = (await report(r, "event_message", m)).rows[0].id
  assert((await act(id, "warn", null)).error); assertEquals((await act(id, "warn", "Please be kind")).ok, true)
  id = (await report(r, "event_message", m)).rows[0].id
  assertEquals((await act(id, "restrict_discussion", "Repeated abuse")).ok, true); await denied(w.post(x), "row-level security")
  id = (await report(r, "community", w.c)).rows[0].id
  assert((await act(id, "remove_message", null)).error); assert((await act(id, "restrict_discussion", null)).error); assertEquals((await act(id, "dismiss", null)).ok, true)
})

t("discussion: only the platform admin can lift or shorten a restriction the admin placed", async () => {
  const w = await talk(); const a = await admin(); const x = await user("Bad"); await w.join(x); const m = await w.post(x)
  const id = (await report(await user(), "event_message", m)).rows[0].id
  assertEquals((await as(a, "select admin_moderate_report($1,'restrict_discussion','Abuse') r", [id], "aal2")).rows[0].r.ok, true)
  const ban = async () => (await one("select id, placed_by_admin p, lifted_at is null active from discussion_bans where user_id=$1 order by created_at desc limit 1", [x]))
  const b = await ban(); assertEquals([b.p, b.active], [true, true])
  await denied(as(w.owner, "select lift_discussion_ban($1)", [b.id], "aal2"), "only Chigzo can lift it")
  await denied(as(w.owner, "select restrict_from_discussion($1,$2,'24h','Shorter')", [w.e, x]), "Only Chigzo can change that")
  assertEquals((await ban()).active, true); await denied(w.post(x), "row-level security")
  assertEquals((await as(a, "select id from discussion_bans where user_id=$1", [x], "aal2")).rows.length, 1)
  assertEquals((await as(a, "select lift_discussion_ban($1) r", [b.id], "aal2")).rows[0].r.ok, true)
  assertEquals((await ban()).active, false); await w.join(x); await w.post(x)
  // The community still manages its own restrictions.
  const own = (await as(w.owner, "select restrict_from_discussion($1,$2,'24h','Spam') r", [w.e, x])).rows[0].r
  assertEquals((await as(w.owner, "select lift_discussion_ban($1) r", [own.ban_id])).rows[0].r.ok, true)
})

t("refund review: an admin cannot record an invented or offline refund, and needs the second factor", async () => {
  const w = await world(); const e = await w.ev(); const a = await admin(); const tk = await w.ticket(e)
  const job = (await one("insert into event_cancellation_jobs(event_id,status) values ($1,'processing') returning id", [e])).id
  const task = (await one("insert into refund_task_queue(job_id,event_id,registration_id,status,attempt_count) values ($1,$2,$3,'manual_review',5) returning id", [job, e, tk.id])).id
  const resolve = (who: string, kind: string, aal = "aal2") => as(who, "select admin_resolve_refund_task($1,$2,$3,'rfnd_INVENTED1234','Paid the customer by bank transfer') r", [task, kind, a], aal)
  await q("update app_security_config set mfa_enforced=true")
  await denied(resolve(a, "adopt_provider_refund"), "checked at Razorpay")
  await denied(resolve(a, "manual_settlement"), "only through Razorpay")
  await denied(resolve(w.owner, "retry_task"), "Unauthorized")
  assertEquals((await one("select status from refund_task_queue where id=$1", [task])).status, "manual_review")
  let refused = false
  try { await resolve(a, "retry_task", "aal1") } catch { refused = true }
  assertEquals(refused, true)
  assertEquals((await resolve(a, "retry_task")).rows[0].r.ok, true)
  assertEquals((await one("select status, attempt_count n from refund_task_queue where id=$1", [task])), { status: "pending", n: 0 })
})

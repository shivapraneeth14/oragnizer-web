// Account deletion, community closure, profile privacy and database hardening on
// a real Postgres. Run like rbac_tix_db.test.ts (CHECKOUT_TEST_DB_URL = throwaway local database).
import { assert, assertEquals, assertRejects } from "jsr:@std/assert"
import { as, denied, one, q, side, t, user, world } from "./_db.ts"

const svc = async (fn: string, ...a: unknown[]) =>
  (await one(`with c as materialized (select set_config('request.jwt.claims','{"role":"service_role"}',true)) select ${fn}(${a.map((_, i) => `$${i + 1}`)}) r from c`, a)).r
const start = (u: string, by = u) => svc("start_account_deletion", u, by)
const cancel = (u: string) => svc("cancel_account_deletion", u, u)
const purge = (u: string, media: string | null = null) => svc("purge_account", u, media)
const due = (u: string) => q("update profiles set deletion_grace_started_at=now()-interval '31 days', deletion_purging_at=now() where id=$1", [u])
const codes = (r: { blockers?: { code: string }[] }) => (r.blockers ?? []).map((b) => b.code)
const ended = (e: string) => side("update events set start_date=now()-interval '2 days', end_date=now()-interval '1 day' where id=$1", [e])

t("deletion: every obligation blocks, at request and again before the purge", async () => {
  const w = await world(); const e = await w.ev("published", 50000)
  assertEquals(codes(await start(w.owner)), ["owns_community"])
  const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a])
  assertEquals(codes(await start(a)), ["administrator"])
  const tk = await w.ticket(e)
  assertEquals(codes(await start(tk.u)), ["active_tickets"])
  await ended(e)
  const p = (await one("insert into payments(registration_id,amount,status,razorpay_order_id) values ($1,53000,'pending',$2) returning id", [tk.id, `order_${tk.id}`])).id
  assertEquals(codes(await start(tk.u)), ["payment_in_progress"])
  // A failed refund is still owed, however old.
  await side("update payments set status='success', refund_status='failed', refund_amount_due=50000 where id=$1", [p])
  assertEquals(codes(await start(tk.u)), ["refund_outstanding"])
  await side("update payments set refund_status='processed', refund_amount_due=null where id=$1", [p])
  assertEquals((await start(tk.u)).ok, true)
  // The world changes during the 30 days: the purge looks again.
  await due(tk.u); await side("update payments set refund_status='failed' where id=$1", [p])
  assertEquals(codes(await purge(tk.u)), ["refund_outstanding"])
  assertEquals((await one("select count(*)::int n from profiles where id=$1", [tk.u])).n, 1)
  const m = await user(); await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MODERATOR')", [w.c, m])
  assertEquals(codes(await start(m)), ["team_member"])
})

t("deletion: request is atomic, repeatable and signs the person out", async () => {
  const u = await user()
  await q("insert into auth.sessions(id,user_id) values (gen_random_uuid(),$1)", [u])
  const first = await Promise.all(Array.from({ length: 5 }, () => start(u)))
  assertEquals(first.filter((r) => r.ok && !r.already).length, 1)
  assertEquals((await one("select count(*)::int n from auth.sessions where user_id=$1", [u])).n, 0)
  assertEquals((await one("select count(*)::int n from audit_log where target_id=$1 and action='deletion_requested'", [u])).n, 1)
  assertEquals((await one("select deletion_requested_by b from profiles where id=$1", [u])).b, "self")
  assertEquals((await cancel(u)).cancelled, true)
  assertEquals((await cancel(u)).cancelled, false)
  await denied(as(u, "select start_account_deletion($1,$1)", [u]), "permission denied")
  await denied(as(u, "select purge_account($1)", [u]), "permission denied")
})

t("deletion: cancelling keeps a suspension, and suspension keeps the deletion", async () => {
  const u = await user(); await start(u)
  await side("update profiles set suspended_at=now(), suspension_reason='Fraud review' where id=$1", [u])
  await cancel(u)
  const p = await one("select suspended_at is not null s, deletion_grace_started_at g from profiles where id=$1", [u])
  assertEquals([p.s, p.g], [true, null])
})

t("deletion: keep and purge can never both succeed", async () => {
  for (let i = 0; i < 15; i++) {
    const u = await user(); await start(u)
    await q("update profiles set deletion_grace_started_at=now()-interval '31 days' where id=$1", [u])
    const claimed = q("select * from claim_due_deletions(50)").then(() => purge(u))
    const [c, p] = await Promise.all([cancel(u), claimed])
    const alive = (await one("select count(*)::int n from profiles where id=$1", [u])).n === 1
    assertEquals(alive, !p.ok)
    if (c.cancelled) assert(alive, "a kept account was purged")
  }
})

t("deletion: one failing or blocked account never holds up the others", async () => {
  const blocked = await Promise.all(Array.from({ length: 3 }, () => user())); const w = await world(); const e = await w.ev()
  for (const u of blocked) await q("insert into registrations(event_id,user_id,status,qr_code) values ($1,$2,'confirmed',gen_random_uuid()::text)", [e, u])
  const fine = await user()
  await q("update profiles set deletion_grace_started_at=now()-interval '90 days' where id=any($1)", [blocked])
  await q("update profiles set deletion_grace_started_at=now()-interval '31 days' where id=$1", [fine])
  let gone = false
  for (let run = 0; run < 4 && !gone; run++) {
    for (const { claim_due_deletions: id } of await q("select claim_due_deletions(2)")) {
      if ((await purge(id)).ok) gone ||= id === fine
      else await svc("release_deletion_claim", "account", id)
    }
  }
  assert(gone, "blocked accounts filled every batch")
  // A claim left behind by a crashed run is picked up again.
  const u = await user(); await due(u); await q("update profiles set deletion_purging_at=now()-interval '31 minutes' where id=$1", [u])
  assert((await q("select claim_due_deletions(50) id")).some((r) => r.id === u))
})

t("deletion: purge leaves no trace of the person anywhere, and keeps financial and consent evidence", async () => {
  const w = await world(); const e = await w.ev("published", 50000); const staff = await user("Staff"); await w.grant(staff, ["check_in.scan"], e)
  const tk = await w.ticket(e, "attended"); const u = tk.u; const mail = (await one("select email m from profiles where id=$1", [u])).m
  await q("update registrations set checked_in_by=$2 where id=$1", [(await w.ticket(e, "attended")).id, u])
  const pay = (await one("insert into payments(registration_id,amount,status) values ($1,53000,'success') returning id", [tk.id])).id
  await side(`insert into payment_sales(payment_id,registration_id,event_id,community_id,user_id,gross_amount,ticket_amount,platform_fee,razorpay_payment_id,razorpay_order_id,captured_at,base_ticket_amount,customer_ticket_amount)
              values ($1,$2,$3,$4,$5,53000,50000,3000,$6,$7,now(),50000,50000)`, [pay, tk.id, e, w.c, u, `pay_${pay}`, `order_${pay}`])
  await q("insert into consent_log(user_id,consent_version,source) values ($1,'2026-11-20','web')", [u])
  await q("insert into audit_log(actor_id,action,target_type,target_id,details) values ($1,'x','user',$1,$2)", [u, { email: mail, who: u }])
  await q("insert into payment_audit_log(action,details) values ('x',$1)", [{ email: mail, nested: { id: u } }])
  await q("insert into organizer_activity(community_id,actor_id,action,summary,details,target_type,target_id) values ($1,$2,'x',$3,$4,'user',$2)", [w.c, u, `Invited ${mail}`, { user_id: u }])
  await q("insert into admin_alerts(severity,category,title,details) values ('info','auth','x',$1)", [{ user_id: u, mail }])
  await q("insert into notifications(user_id,type,title,body,payload) values ($1,'x','x',$2,$3)", [w.owner, `${mail} joined`, { user: u }])
  await q("insert into organizer_access_grants(community_id,email,permissions,granted_by) values ($1,$2,'{check_in.scan}',$3)", [w.c, mail, w.owner])
  await q("insert into event_messages(event_id,user_id,content) values ($1,$2,'hi')", [e, u])
  await q("insert into content_reports(reporter_id,target_type,target_id,reason,details) values ($1,'user',$2,'Spam',$3)", [staff, u, `about ${mail} ${u}`])
  await q(`insert into event_schedule_changes(event_id,community_id,changed_by,previous_start,previous_end,new_start,new_end,confirmed_bookings)
           values ($1,$2,$3,now(),now()+interval '1 hour',now()+interval '1 day',now()+interval '2 days',1)`, [e, w.c, u])
  await q("insert into organizer_access_grants(community_id,user_id,email,permissions,granted_by) values ($1,$2,$3,'{events.edit}',$4)", [w.c, u, `other-${mail}`, w.owner])
  // The sale ledger refuses every change, including this one while nobody is being purged.
  for (const c of ["user_id=null", "gross_amount=1", "ticket_amount=ticket_amount+1"]) await denied(q(`update payment_sales set ${c} where payment_id=$1`, [pay]), "append-only")
  await ended(e); assertEquals((await start(u)).ok, true); await due(u)
  await denied(q("update payment_sales set user_id=null, gross_amount=1 where payment_id=$1", [pay]), "append-only")
  assertEquals(await purge(u, "chigzo/avatars/a1"), { ok: true })
  // Look in every table in the public schema, not a chosen list.
  const cols = await q(`select c.relname t from pg_class c where relnamespace='public'::regnamespace and relkind='r'`)
  const left: string[] = []
  for (const { t: name } of cols) {
    const r = await one(`select count(*)::int n from public."${name}" x where x::text like '%'||$1||'%' or x::text like '%'||$2||'%'`, [u, mail])
    if (r.n) left.push(name)
  }
  assertEquals(left, [])
  assertEquals((await one("select changed_by c, confirmed_bookings n from event_schedule_changes where event_id=$1", [e])), { c: null, n: 1 })
  for (const x of ["auth.sessions where user_id", "auth.users where id", "organizer_access_grants where user_id"]) {
    assertEquals((await one(`select count(*)::int n from ${x}=$1`, [u])).n, 0, x)
  }
  assertEquals((await one("select ticket_amount a, user_id u from payment_sales where payment_id=$1", [pay])), { a: 50000, u: null })
  const c = await one("select count(*)::int n from consent_log where subject_ref=encode(sha256(convert_to($1,'UTF8')),'hex')", [u])
  assertEquals(c.n, 1)
  assertEquals((await one("select count(*)::int n from media_cleanup_jobs where public_id='chigzo/avatars/a1'")).n, 1)
})

t("deletion: a purge that fails half way changes nothing", async () => {
  const u = await user(); await q("insert into consent_log(user_id,consent_version,source) values ($1,'2026-11-20','web')", [u]); await due(u)
  await q(`create or replace function public._boom() returns trigger language plpgsql as $$ begin if old.id='${u}' then raise exception 'boom'; end if; return old; end $$`)
  await q("create trigger zz_boom before delete on auth.users for each row execute function public._boom()")
  await denied(purge(u), "boom")
  await q("drop trigger zz_boom on auth.users")
  assertEquals((await one("select count(*)::int n from consent_log where user_id=$1", [u])).n, 1)
  assertEquals((await one("select count(*)::int n from profiles where id=$1", [u])).n, 1)
})

t("closure: an ended event is finished; money, refunds, payouts and live events block", async () => {
  const w = await world(); const e = await w.ev("published", 50000); const a = await user()
  const plan = () => svc("schedule_community_closure", w.c, a)
  assertEquals(codes(await plan()), ["active_events"])
  const tk = await w.ticket(e); await ended(e)
  const p = (await one("insert into payments(registration_id,amount,status) values ($1,53000,'success') returning id", [tk.id])).id
  await side("update payments set refund_status='failed' where id=$1", [p]); assertEquals(codes(await plan()), ["refunds_outstanding"])
  await side("update payments set refund_status=null where id=$1", [p])
  await side("update communities set wallet_balance=50000 where id=$1", [w.c]); assertEquals(codes(await plan()), ["wallet_balance"])
  await side("update communities set wallet_balance=0 where id=$1", [w.c])
  const tr = (await one("insert into payout_transfers(community_id,utr,total_amount) values ($1,$2,100) returning id", [w.c, `U${crypto.randomUUID().slice(0, 12)}`])).id
  const po = crypto.randomUUID()
  await side("insert into payout_items(id,community_id,amount,status,transfer_id) values ($3,$1,100,'pending_confirmation',$2)", [w.c, tr, po])
  assertEquals(codes(await plan()), ["payouts_open"])
  await side("delete from payout_items where id=$1", [po])
  assertEquals((await plan()).ok, true); assertEquals((await plan()).error, "already_scheduled")
  await denied(w.ev(), "closing or closed")
  assertEquals((await svc("cancel_community_closure", w.c, a, "admin")).ok, true)
  assertEquals((await one("select is_hidden h from communities where id=$1", [w.c])).h, false)
})

t("closure: closing keeps history, frees the name and the owner, and stays closed", async () => {
  const w = await world(); const e = await w.ev(); const off = await w.ev(); await w.ticket(e); await ended(e); await side("update events set status='cancelled' where id=$1", [off]); const staff = await user(); await w.grant(staff, ["events.edit"])
  await q("insert into community_beneficiaries(community_id,cashfree_beneficiary_id,account_holder,bank_account_number,bank_ifsc,label) values ($1,$2,'Asha Rao','123456789012','HDFC0001234','Main')", [w.c, `b_${w.c}`])
  assertEquals((await svc("schedule_community_closure", w.c, w.owner)).ok, true)
  await q("update communities set deletion_grace_started_at=now()-interval '31 days' where id=$1", [w.c])
  assertEquals((await svc("close_community", w.c)).reason, "not_claimed")
  assert((await q("select claim_due_community_deletions(50) id")).some((r) => r.id === w.c))
  assertEquals((await svc("close_community", w.c)).ok, true)
  assertEquals((await one("select count(*)::int n from registrations where event_id=$1", [e])).n, 1)
  await side("insert into payout_items(community_id,event_id,amount,status,transfer_id,confirmed_by_user) values ($1,$2,100,'success',gen_random_uuid(),$3)", [w.c, e, w.owner])
  assertEquals((await one("select account_holder||bank_account_number||bank_ifsc v from community_beneficiaries where community_id=$1", [w.c])).v, "[redacted][redacted][redacted]")
  assertEquals((await one("select count(*)::int n from organizer_access_grants where community_id=$1 and revoked_at is null", [w.c])).n, 0)
  await denied(w.ev(), "closing or closed")
  assertEquals((await svc("community_name_available", `  c   ${w.owner.toUpperCase()} `)), true, "the name may be used again")
  assertEquals((await start(w.owner)).ok, true, "a closed community no longer holds its owner"); await due(w.owner)
  assertEquals((await purge(w.owner)).ok, true)
  assertEquals((await one("select owner_id o, name is not null n from communities where id=$1", [w.c])), { o: null, n: true })
  const live = await world(); await denied(q("update communities set owner_id=null where id=$1", [live.c]), "communities_live_has_owner")
})

t("names: one community name, whatever its case and spacing", async () => {
  const w = await world(); const n = (await one("select name n from communities where id=$1", [w.c])).n; const o = await user()
  await denied(q("insert into communities(name,description,owner_id) values ($1,'x',$2)", [`  ${n.toLowerCase()} `, o]), "uq_communities_live_name")
  assertEquals(await svc("community_name_available", n.toUpperCase()), false)
  assertEquals(await svc("community_name_available", "100%_off"), true, "% and _ match only themselves")
})

t("profiles: no bulk listing, no account dates, one username rule", async () => {
  const w = await world(); const a = await user("Anon"); const b = await user("Other"); const tk = await w.ticket(await w.ev())
  const sees = async (who: string | null, id: string) => (await as(who, "select id from profiles where id=$1", [id])).rowCount
  assertEquals([await sees(null, a), await sees(b, a), await sees(a, a)], [0, 0, 1])
  assertEquals([await sees(null, w.owner), await sees(w.owner, tk.u), await sees(b, tk.u)], [1, 1, 0])
  for (const c of ["email", "deleted_at", "deletion_grace_started_at", "suspended_at", "is_admin"]) await denied(as(a, `select ${c} from profiles where id=$1`, [a]), "permission denied")
  assertEquals((await as(a, "select get_my_account_status() r")).rows[0].r, { suspended: false, deleted: false, deletion_grace_started_at: null })
  const set = (who: string, name: string | null) => as(who, "update profiles set username=$2 where id=$1", [who, name])
  await set(a, "Meera.K_9"); await denied(set(b, "meera.k_9"), "uq_profiles_username_ci")
  for (const bad of ["ab", "has space", "x".repeat(31), "né"]) await denied(set(b, bad), "3 to 30")
  await denied(as(b, "update profiles set is_admin=true where id=$1", [b]), "permission denied")
  // An old name that breaks the rule does not block other updates.
  await side("update profiles set username='old name!' where id=$1", [b]); await as(b, "update profiles set first_name='New' where id=$1", [b])
  await q("update auth.users set email=$2 where id=$1", [b, `new-${b}@example.test`])
  assertEquals((await one("select email e from profiles where id=$1", [b])).e, `new-${b}@example.test`)
})

t("database: clients cannot truncate, or write tables they have no business with", async () => {
  const bad = await q(`select c.relname||':'||r.rolname||':'||p.priv v from pg_class c, (values ('anon'),('authenticated')) r(rolname), (values ('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(priv)
    where c.relnamespace='public'::regnamespace and c.relkind='r' and c.relowner='postgres'::regrole and has_table_privilege(r.rolname, c.oid, p.priv)
    union all select c.relname||':anon write' from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r' and c.relowner='postgres'::regrole
      and (has_any_column_privilege('anon',c.oid,'INSERT') or has_any_column_privilege('anon',c.oid,'UPDATE') or has_table_privilege('anon',c.oid,'DELETE'))
    union all select relname||':no RLS' from pg_class where relnamespace='public'::regnamespace and relkind='r' and not relrowsecurity`)
  assertEquals(bad.map((r) => r.v), [])
  const u = await user(); const w = await world(); const e = await w.ev()
  await denied(as(u, "insert into community_applications(user_id,community_name,status) values ($1,'Mine','approved')", [u]), "permission denied")
  await denied(as(u, "insert into reviews(event_id,user_id,rating) values ($1,$2,5)", [e, u]), "permission denied")
  await denied(as(u, "insert into waitlist_entries(event_id,user_id) values ($1,$2)", [e, u]), "permission denied")
  for (const tb of ["payment_sales", "payments", "payment_orders", "financial_journal", "audit_log", "payment_audit_log", "payout_items", "refund_clawbacks"]) {
    await denied(q(`truncate ${tb} cascade`), "TRUNCATE is not allowed")
  }
  // New objects start closed.
  await q("grant create on schema public to postgres; set role postgres; create table public._probe(id int); create function public._probe_fn() returns int language sql as 'select 1'; reset role")
  await denied(as(u, "select * from _probe"), "permission denied"); await denied(as(u, "select _probe_fn()"), "permission denied")
})

t("database: a payment the provider knows cannot be deleted, directly or by cascade", async () => {
  const w = await world(); const e = await w.ev("published", 50000); const tk = await w.ticket(e)
  const p = (await one("insert into payments(registration_id,amount,status,razorpay_order_id) values ($1,53000,'success',$2) returning id", [tk.id, `order_${tk.id}`])).id
  await denied(q("delete from payments where id=$1", [p]), "cannot be deleted")
  await denied(q("delete from registrations where id=$1", [tk.id]))
})

t("rate limit: 25 parallel calls with a limit of 5 allow exactly 5", async () => {
  const id = crypto.randomUUID()
  const r = await Promise.all(Array.from({ length: 25 }, () => svc("check_rate_limit", id, "x", 5, 60)))
  assertEquals(r.filter(Boolean).length, 5)
})

t("workers: silence raises one alert, and a success clears it", async () => {
  const open = async () => (await one("select count(*)::int n from admin_alerts where title like '%purge-deleted-accounts has stopped%' and status='open'")).n
  await q("update worker_health set last_success_at=now()-interval '4 hours'")
  await svc("check_worker_health"); await svc("check_worker_health"); assertEquals(await open(), 1)
  await svc("record_worker_run", "purge-deleted-accounts", true, null); await svc("check_worker_health"); assertEquals(await open(), 0)
})

t("cancellation: a job whose last step was missed finishes on the next run", async () => {
  const w = await world(); const e = await w.ev(); await side("update events set status='cancelling' where id=$1", [e])
  await q("insert into event_cancellation_jobs(event_id,initiated_by,status) values ($1,$2,'processing')", [e, w.owner])
  await svc("advance_cancellation_jobs")
  assertEquals((await one("select status s from events where id=$1", [e])).s, "cancelled")
})

t("notices: one per confirmation, also for a paid booking", async () => {
  const w = await world(); const e = await w.ev(); const tk = await w.ticket(e, "pending")
  const n = async () => (await one("select count(*)::int n from notifications where user_id=$1 and type='registration_confirmed'", [tk.u])).n
  assertEquals(await n(), 0); await q("update registrations set status='confirmed' where id=$1", [tk.id]); assertEquals(await n(), 1)
  await q("update registrations set status='attended' where id=$1", [tk.id]); assertEquals(await n(), 1)
})

const pic = (name: string, kind = "image") => `https://res.cloudinary.com/demo/${kind}/upload/v17/chigzo/${name}.jpg`
const queued = async (id: string) => (await q("select resource_type t from media_cleanup_jobs where public_id=$1", [id])).map((r) => r.t)

t("media: replacing or removing a file queues the old one, whoever makes the change", async () => {
  const w = await world(); const e = await w.ev(); const u = await user(); const n = crypto.randomUUID()
  const saved = (id: string, url: string | null) => as(u, "update profiles set avatar_url=$2 where id=$1", [id, url])
  await saved(u, pic(`a1-${n}`)); assertEquals(await queued(`chigzo/a1-${n}`), [])
  await saved(u, pic(`a2-${n}`)); assertEquals(await queued(`chigzo/a1-${n}`), ["image"])
  await as(u, "update profiles set first_name='Same' where id=$1", [u]); assertEquals(await queued(`chigzo/a2-${n}`), [])
  await q("update events set video_url=$2 where id=$1", [e, pic(`v-${n}`, "video")]); await q("update events set video_url=null where id=$1", [e])
  assertEquals(await queued(`chigzo/v-${n}`), ["video"])
  const m = (await one("insert into media(mediable_type,mediable_id,type,url) values ('event',$1,'image',$2) returning id", [e, pic(`g-${n}`)])).id
  await as(w.owner, "delete from media where id=$1", [m]); assertEquals(await queued(`chigzo/g-${n}`), ["image"])
})

t("media: a file anybody still uses is never cleaned up, and names match exactly", async () => {
  const w = await world(); const e = await w.ev(); const [a, b] = [await user(), await user()]; const n = crypto.randomUUID()
  const inUse = (name: string) => svc("media_in_use", `chigzo/${name}`)
  // Somebody points at another person's photo and then lets go of it.
  for (const u of [a, b]) await as(u, "update profiles set avatar_url=$2 where id=$1", [u, pic(`p-${n}`)])
  await as(b, "update profiles set avatar_url=null where id=$1", [b])
  assertEquals([await inUse(`p-${n}`), await inUse(`p-${n}`.slice(0, -1)), await inUse(`p-${n}x`)], [true, false, false])
  await q("update events set image_url=$2 where id=$1", [e, `${pic(`e-${n}`).replace("/upload/", "/upload/w_100,q_auto/")}?x=1`])
  await q("update communities set banner_url=$2 where id=$1", [w.c, pic(`c-${n}`)])
  assertEquals([await inUse(`e-${n}`), await inUse(`c-${n}`)], [true, true])
  await q("insert into content_reports(reporter_id,target_type,target_id,reason) values ($1,'event',$2,'Spam')", [a, e])
  await q("update events set image_url=null where id=$1", [e])
  assertEquals(await inUse(`e-${n}`), true, "evidence in a report is kept")
  await denied(as(a, "select media_in_use('x')"), "permission denied")
})

t("media: only uploads made through the app are accepted", async () => {
  const u = await user(); const set = (url: string) => as(u, "update profiles set avatar_url=$2 where id=$1", [u, url])
  for (const bad of ["https://evil.example/x.jpg", "http://res.cloudinary.com/demo/image/upload/v1/a.jpg", "https://res.cloudinary.com.evil.example/a.jpg", "javascript:alert(1)"]) await denied(set(bad), "uploaded through the app")
  await set("https://lh3.googleusercontent.com/a/abc")
})

t("community: the published contact is public, a decision is told in the app", async () => {
  const w = await world(); const u = await user()
  await q("update communities set contact_email='hello@example.test', contact_phone='+91 80000 00000' where id=$1", [w.c])
  const r = (await as(null, "select contact_email e, contact_phone p from get_public_community_by_id($1)", [w.c])).rows
  assertEquals(r, [{ e: "hello@example.test", p: "+91 80000 00000" }])
  const app = (await one("insert into community_applications(user_id,community_name,category,description,city,state,country,contact_email,contact_phone,rules,status) values ($1,$2,'Music','x','Pune','Maharashtra','India','a@example.test','1','Be kind','pending') returning id", [u, `App ${u}`])).id
  await q("update community_applications set status='rejected', rejection_reason='Please add a description.' where id=$1", [app])
  await q("update community_applications set updated_at=now() where id=$1", [app])
  const told = await q("select body b from notifications where user_id=$1 and type='community_application'", [u])
  assertEquals(told.length, 1); assert(told[0].b.includes("Please add a description."))
})

t("pause: an admin can stop new bookings everywhere, and only an admin with a second factor", async () => {
  const w = await world(); const e = await w.ev(); const [admin, u] = [await user("Admin"), await user()]
  const book = () => svc("register_free_event", e, u)
  const pause = (who: string, on: boolean, aal = "aal2") => as(who, "select admin_set_sales_paused($1,$2) r", [on, "Release in progress"], aal)
  await q("update app_security_config set mfa_enforced=true")
  await denied(pause(u, true), "Not authorized")
  await side("update profiles set is_admin=true where id=$1", [admin])
  await denied(pause(admin, true, "aal1"), "Not authorized")
  const seen = async (who: string, aal = "aal2") => (await as(who, "select admin_get_sales_paused() r", [], aal)).rows[0].r
  await denied(seen(u), "Not authorized"); await denied(seen(admin, "aal1"), "Not authorized")
  assertEquals(await seen(admin), false)
  await pause(admin, true); assertEquals((await book()).ok, false); assertEquals(await seen(admin), true)
  await pause(admin, false); assertEquals((await book()).ok, true)
  assertEquals((await one("select count(*)::int n from audit_log where actor_id=$1 and action in ('sales_paused','sales_resumed')", [admin])).n, 2)
})

t("suspension: no new payout account, no switch and no application; removal still works", async () => {
  const w = await world(); const owner = (await one("select owner_id o from communities where id=$1", [w.c])).o
  const change = (action: string, id: string | null = null, number = "5010001111", who = owner) =>
    svc("change_payout_account", who, w.c, action, id, "Meera K", number, "HDFC0000001", "Main")
  const rows = () => q("select id, is_active a from community_beneficiaries where community_id=$1 order by created_at, id", [w.c])
  assertEquals((await change("add")).ok, true); assertEquals((await change("add", null, "5010002222")).ok, true)
  assertEquals((await change("add")).error, "duplicate_account")
  assertEquals((await change("add", null, "5010009999", await user())).error, "not_owner")
  const off = (await rows()).find((r: { a: boolean }) => !r.a)!.id; const on = (await rows()).find((r: { a: boolean }) => r.a)!.id
  assertEquals((await change("remove", on)).error, "account_active")
  await side("update profiles set suspended_at=now(), suspension_reason='Account takeover' where id=$1", [owner])
  assertEquals((await change("add", null, "5010003333")).error, "account_suspended")
  assertEquals((await change("switch", off)).error, "account_suspended")
  // The table refuses too, whatever code writes to it.
  await denied(q("insert into community_beneficiaries(community_id,cashfree_beneficiary_id,account_holder,bank_account_number,bank_ifsc,is_active) values ($1,'x','X','xxxxxx4444','HDFC0000001',false)", [w.c]), "account_suspended")
  await q("update community_beneficiaries set is_active=false where id=$1", [on])
  await denied(q("update community_beneficiaries set is_active=true where id=$1", [off]), "account_suspended")
  await denied(q("insert into community_applications(user_id,community_name,category,description,city,state,country,contact_email,contact_phone,rules,status) values ($1,'S','Music','x','Pune','Maharashtra','India','a@example.test','1','Be kind','pending')", [owner]), "account_suspended")
  await q("delete from community_beneficiaries where id=$1", [off])
  await side("update profiles set suspended_at=null where id=$1", [owner])
  assertEquals((await change("switch", on)).ok, true)
})

t("payout accounts: switching at the same time always leaves exactly one in use", async () => {
  const w = await world(); const owner = (await one("select owner_id o from communities where id=$1", [w.c])).o
  const change = (...a: unknown[]) => svc("change_payout_account", owner, w.c, ...a)
  const added = await Promise.all(Array.from({ length: 6 }, (_, i) => change("add", null, "Meera K", `501000000${i}`, "HDFC0000001", "A")))
  assert(added.every((r) => r.ok))
  const ids = (await q("select id from community_beneficiaries where community_id=$1", [w.c])).map((r: { id: string }) => r.id)
  await Promise.all(Array.from({ length: 24 }, (_, i) => change("switch", ids[i % ids.length])))
  const s = await one("select count(*) filter (where b.is_active)::int n, bool_and(not b.is_active or c.cashfree_beneficiary_id=b.cashfree_beneficiary_id) same from community_beneficiaries b join communities c on c.id=b.community_id where c.id=$1", [w.c])
  assertEquals([s.n, s.same], [1, true])
})

t("deletion: staff access stops while deletion is scheduled and returns if the account is kept", async () => {
  const w = await world(); const e = await w.ev(); const staff = await user()
  const may = async () => (await as(staff, "select has_event_permission($1,'check_in.scan') r", [e])).rows[0].r
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER') on conflict do nothing", [w.c, staff])
  await q("insert into organizer_access_grants(community_id,user_id,email,permissions,granted_by,activated_at) select $1,$2,email,array['check_in.scan','check_in.view'],(select owner_id from communities where id=$1),now() from profiles where id=$2", [w.c, staff])
  assertEquals(await may(), true)
  assertEquals((await start(staff)).ok, true); assertEquals(await may(), false)
  assertEquals((await cancel(staff)).cancelled, true); assertEquals(await may(), true)
})

t("bank numbers: encrypted, masked everywhere, revealed only to an admin with a second factor, and erased", async () => {
  const w = await world(); const [admin, other] = [await user("Admin"), await user()]
  const owner = (await one("select owner_id o from communities where id=$1", [w.c])).o; const number = "50100098765432"
  await side("update profiles set is_admin=true where id=$1", [admin]); await q("update app_security_config set mfa_enforced=true")
  const add = (n: string, ifsc = "HDFC0000001") => svc("change_payout_account", owner, w.c, "add", null, "Meera K", n, ifsc, "Main")
  const secrets = async () => (await one("select count(*)::int n from vault.secrets where name like 'beneficiary_%' and name in (select 'beneficiary_'||id from community_beneficiaries where community_id=$1)", [w.c])).n
  assertEquals((await add("xxxxxx5432")).error, "invalid_number")
  assertEquals((await add(number)).ok, true)
  assertEquals((await add(number)).error, "duplicate_account")
  // Same last four digits and branch, but a different account.
  assertEquals((await add("50100011115432")).ok, true); assertEquals(await secrets(), 2)
  const b = await one("select id, bank_account_number n, has_full_number f from community_beneficiaries where community_id=$1 and not is_active", [w.c])
  assertEquals([b.n, b.f], ["xxxxxx5432", true])
  assertEquals((await one("select secret s from vault.secrets where name=$1", [`beneficiary_${b.id}`])).s.includes(number), false)

  const reveal = (who: string, aal = "aal2", id = b.id) => as(who, "select admin_reveal_beneficiary($1,$2) r", [w.c, id], aal)
  const seen = async () => (await one("select count(*)::int n from payment_audit_log where action='beneficiary_full_reveal' and details->>'community_id'=$1", [w.c])).n
  for (const [who, aal] of [[owner, "aal2"], [other, "aal2"], [admin, "aal1"]]) await assertRejects(() => reveal(who, aal))
  assertEquals(await seen(), 0)
  assertEquals((await reveal(admin)).rows[0].r.bank_account_number, number); assertEquals(await seen(), 1)
  // Nobody reads the store, and the owner cannot rewrite an account directly.
  for (const who of [owner, admin]) await assertRejects(() => as(who, "select * from beneficiary_account_secrets", [], "aal2"))
  await assertRejects(() => as(owner, "update community_beneficiaries set bank_ifsc='ICIC0000009' where id=$1", [b.id]))
  await assertRejects(() => as(owner, "insert into community_beneficiaries(community_id,cashfree_beneficiary_id,account_holder,bank_account_number,bank_ifsc) values ($1,'x','X','1','HDFC0000001')", [w.c]))
  await assertRejects(() => as(owner, "delete from community_beneficiaries where id=$1", [b.id]))
  assertEquals((await as(owner, "select count(*)::int n from community_beneficiaries where community_id=$1", [w.c])).rows[0].n, 2)
  assertEquals((await as(other, "select count(*)::int n from community_beneficiaries where community_id=$1", [w.c])).rows[0].n, 0)

  // Removing or redacting an account erases its number; no false reveal is recorded.
  assertEquals((await svc("change_payout_account", owner, w.c, "remove", b.id)).ok, true)
  assertEquals((await one("select count(*)::int n from vault.secrets where name=$1", [`beneficiary_${b.id}`])).n, 0)
  const last = (await one("update community_beneficiaries set bank_account_number='[redacted]' where community_id=$1 returning id", [w.c])).id
  assertEquals(await secrets(), 0)
  assertEquals((await reveal(admin, "aal2", last)).rows[0].r.error, "full_number_not_stored"); assertEquals(await seen(), 1)
})

t("workers: only one run at a time, and a crashed run frees itself", async () => {
  const w = `lease_${crypto.randomUUID().slice(0, 8)}`; await q("insert into worker_health(worker,max_silence) values ($1,'15 minutes')", [w])
  const go = async () => (await one("select start_worker_run($1) r", [w])).r
  const all = await Promise.all(Array.from({ length: 8 }, go)); assertEquals(all.filter(Boolean).length, 1)
  await q("select record_worker_run($1,false,'boom')", [w]); assertEquals(await go(), true)
  assertEquals(await go(), false); await q("update worker_health set running_until=now()-interval '1 second' where worker=$1", [w]); assertEquals(await go(), true)
  await q("delete from worker_health where worker=$1", [w])
})

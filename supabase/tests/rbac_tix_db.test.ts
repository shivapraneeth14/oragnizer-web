// RBAC / TIX rules against a real Postgres, as real client roles.
//   CHECKOUT_TEST_DB_URL=postgres://supabase_admin:...@127.0.0.1:55439/postgres \
//     deno test --allow-all --no-check supabase/tests/rbac_tix_db.test.ts
// The URL must be a throwaway local database: the tests commit rows.
import { assert, assertEquals } from "jsr:@std/assert"
import { as, can, denied, one, q, scan, side, t, user, world } from "./_db.ts"

t("money and internal functions are closed to signed-in users", async () => {
  const u = await user()
  for (const f of ["journal_post_chargeback_reversal(gen_random_uuid(),gen_random_uuid(),1,'x')", "scan_ticket(gen_random_uuid(),'x',null,null,null)",
    "is_user_suspended(gen_random_uuid())", "user_has_event_permission(gen_random_uuid(),gen_random_uuid(),'events.edit')"]) {
    await denied(as(u, `select public.${f}`), "permission denied")
  }
  const open = await q(`select oid::regprocedure::text f from pg_proc where pronamespace='public'::regnamespace
    and (proname like '%\\_\\_legacy' or proname like 'journal\\_post%') and has_function_privilege('authenticated',oid,'execute')`)
  assertEquals(open, [])
})

t("an admin session without the second factor has no admin rights at all", async () => {
  const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a])
  const w = await world(); const e = await w.ev()
  const was = (await one("select is_mfa_enforced() r")).r
  await q("update app_security_config set mfa_enforced=true")
  try {
    const f = async (aal: string) => (await as(a, "select is_admin_account() acc, is_admin_user() adm, has_event_permission($1,'events.edit') ev", [e], aal)).rows[0]
    assertEquals(await f("aal1"), { acc: true, adm: false, ev: false })
    assertEquals(await f("aal2"), { acc: true, adm: true, ev: true })
    await denied(as(a, "select admin_suspend_user($1,'reason text')", [w.owner], "aal1"), "Unauthorized")
    assertEquals((await as(a, "select id from payments limit 1", [], "aal1")).rowCount, 0)
  } finally { await q("update app_security_config set mfa_enforced=$1", [was]) }
})

t("grants: scope, expiry, revocation, suspension, closure and owner-only powers", async () => {
  const w = await world(); const [e1, e2] = [await w.ev(), await w.ev()]; const s = await user("Staff")
  const g = await w.grant(s, ["events.edit", "check_in.scan", "payout.view"], e1)
  assert(await can(s, e1, "events.edit")); assert(!await can(s, e2, "events.edit"))
  assert(!await can(s, e1, "payout.view"), "finance is never event scoped")
  assert(!await can(s, e1, "refunds.manage"))
  const all = await w.grant(s, ["payout.view", "payout.manage", "events.edit", "check_in.scan"])
  assert(await can(s, e2, "payout.view")); assert(!await can(s, e2, "payout.manage"), "receipt confirmation is the owner's")
  assert(await can(w.owner, e2, "payout.manage"))
  await q("update organizer_access_grants set revoked_at=now() where id=$1", [all])
  assert(!await can(s, e2, "events.edit")); assert(await can(s, e1, "events.edit"), "unrelated grant survives")
  await q("update organizer_access_grants set expires_at=now()-interval '1 second' where id=$1", [g])
  assert(!await can(s, e1, "events.edit"))
  await q("update organizer_access_grants set expires_at=null where id=$1", [g])
  await side("update profiles set suspended_at=now() where id=$1", [s]); assert(!await can(s, e1, "check_in.scan"))
  await side("update profiles set suspended_at=null where id=$1", [s])
  await side("update profiles set suspended_at=now() where id=$1", [w.owner]); assert(!await can(s, e1, "check_in.scan"), "event grant under a suspended owner")
  assert(!await can(w.owner, e1, "events.edit"))
  await side("update profiles set suspended_at=null where id=$1", [w.owner])
  await q("update communities set deletion_grace_started_at=now() where id=$1", [w.c])
  assert(!await can(s, e1, "events.edit")); assert(await can(s, e1, "check_in.scan"), "existing tickets can still enter")
  await q("update communities set closed_at=now() where id=$1", [w.c])
  assert(!await can(s, e1, "check_in.scan")); assert(await can(w.owner, e1, "payout.view")); assert(!await can(w.owner, e1, "events.edit"))
  assertEquals((await one("select count(*)::int n from organizer_access_grants where community_id=$1 and revoked_at is null", [w.c])).n, 0)
})

t("legacy ORGANIZER / MODERATOR roles and being the creator confer nothing", async () => {
  const w = await world(); const l = await user("Legacy")
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'ORGANIZER')", [w.c, l])
  const e = await w.ev("draft"); await side("update events set created_by=$1 where id=$2", [l, e])
  assert(!await can(l, e, "events.edit"))
  assertEquals((await as(l, "update events set title='x' where id=$1", [e])).rowCount, 0)
  assertEquals((await as(l, "select id from events where id=$1", [e])).rowCount, 0)
  await denied(as(l, "insert into media(mediable_type,mediable_id,type,url) values ('event',$1,'image','https://res.cloudinary.com/c/image/upload/v1/r/y.jpg')", [e]), "row-level security")
})

t("is_community_member no longer matches every community", async () => {
  const a = await world(); const b = await world(); const u = await user()
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER')", [a.c, u])
  const r = (await as(u, "select is_community_member($1) a, is_community_member($2) b", [a.c, b.c])).rows[0]
  assertEquals(r, { a: true, b: false })
})

t("staff see attendees without ticket codes; only the holder reaches registrations", async () => {
  const w = await world(); const e = await w.ev(); const k = await w.ticket(e); const v = await user("Viewer"); await w.grant(v, ["check_in.view"], e)
  const rows = (await as(v, "select * from event_attendees where event_id=$1", [e])).rows
  assertEquals(rows.length, 1); assert(!("qr_code" in rows[0]) && !("retired_qr_hash" in rows[0]))
  assertEquals((await as(v, "select qr_code from registrations where event_id=$1", [e])).rowCount, 0)
  assertEquals((await as(k.u, "select qr_code from registrations where event_id=$1", [e])).rows[0].qr_code, k.qr)
  const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a])
  for (const who of [w.owner, a]) {
    assertEquals((await as(who, "select qr_code from registrations where event_id=$1", [e], "aal2")).rowCount, 0)
    assertEquals((await as(who, "select id from event_attendees where event_id=$1", [e], "aal2")).rowCount, 1)
  }
  assertEquals((await as(await user(), "select * from event_attendees where event_id=$1", [e])).rowCount, 0)
  await denied(as(k.u, "update registrations set status='attended' where id=$1", [k.id]), "permission denied")
  await denied(as(null, "select * from event_attendees"), "permission denied")
})

t("scanning: every outcome is distinct, and exactly one entry per ticket", async () => {
  const w = await world(); const [e, e2] = [await w.ev(), await w.ev()]; const s = await user("Scanner"); await w.grant(s, ["check_in.scan"], e)
  const k = await w.ticket(e)
  assertEquals((await scan(s, "nope")).code, "invalid_code")
  assertEquals((await scan(await user(), k.qr)).code, "not_authorized")
  const other = await w.ticket(e2)
  assertEquals((await scan(s, other.qr)).code, "not_authorized")
  assertEquals((await scan(w.owner, other.qr, { event: e })).code, "wrong_event")
  assertEquals((await scan(w.owner, other.qr, { c: (await world()).c })).code, "wrong_community")
  const res = await Promise.all(Array.from({ length: 12 }, () => scan(s, k.qr, { event: e, c: w.c })))
  assertEquals(res.filter((r) => r.code === "checked_in").length, 1)
  assertEquals(res.filter((r) => r.code === "already_checked_in").length, 11)
  assertEquals((await one("select checked_in_by from registrations where id=$1", [k.id])).checked_in_by, s)
  assertEquals((await one("select count(*)::int n from organizer_activity where action='check_in.scanned' and target_id=$1", [k.id])).n, 1)
  const m = await w.ticket(e); assertEquals((await scan(s, null, { reg: m.id })).code, "checked_in")
  const gone = await w.ticket(e); await q("update registrations set status='cancelled', qr_code=null where id=$1", [gone.id])
  assertEquals((await scan(s, gone.qr)).code, "ticket_cancelled")
  const p = await w.ticket(e, "pending"); assertEquals((await scan(s, p.qr)).code, "not_confirmed")
  const late = await w.ticket(e); await side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 second' where id=$1", [e])
  assertEquals((await scan(s, late.qr)).code, "event_ended")
})

t("attendee search is complete, paged, and hides email from staff", async () => {
  const w = await world(); const e = await w.ev(); const s = await user("Scanner"); await w.grant(s, ["check_in.scan", "check_in.view"], e)
  // Two statements: on a full database sign-up already creates the profile.
  await q("insert into auth.users(id,email) select gen_random_uuid(), 'bulk'||g||'-'||$1||'@example.test' from generate_series(1,1200) g", [e])
  await q(`insert into profiles(id,email,first_name) select id,email,'Bulk'||split_part(email,'-',1) from auth.users where email like 'bulk%-'||$1||'@example.test'
    on conflict (id) do update set first_name=excluded.first_name`, [e])
  await side(`insert into registrations(event_id,user_id,status,qr_code) select $1::uuid, id, 'confirmed', gen_random_uuid()::text from profiles where email like 'bulk%-'||$1::text||'@example.test'`, [e])
  const find = async (actor: string, query: string, mode = "lookup") => (await one("select checkin_attendees($1,$2,$3,$4,$5,20,0) r", [actor, w.c, e, mode, query])).r
  const r = await find(s, "bulk1187"); assertEquals([r.total, r.matches, r.rows.length], [1200, 1, 1]); assert(!r.rows[0].email)
  assertEquals((await find(s, "bulk1187-")).matches, 0, "staff cannot probe by email")
  assert((await find(w.owner, "bulk1187-")).rows[0].email.startsWith("bulk1187-"))
  assertEquals((await find(await user(), "bulk")).allowed, false)
  const seen = new Set<string>()
  for (let o = 0; o < 1200; o += 100) for (const x of (await one("select checkin_attendees($1,$2,$3,'records',null,100,$4) r", [s, w.c, e, o])).r.rows) seen.add(x.id)
  assertEquals(seen.size, 1200)
  assertEquals((await one("select checkin_events($1,$2) r", [s, w.c])).r[0].total, 1200)
})

t("event editors cannot move, oversell, fake counters, cancel, delete or edit after the end", async () => {
  const w = await world(); const w2 = await world(); const e = await w.ev(); const s = await user("Editor"); await w.grant(s, ["events.edit", "events.create"])
  await w2.grant(s, ["events.edit", "events.create"])
  for (const set of ["community_id='" + w2.c + "'", "booked_count=0", "deleted_at=now()", "created_by=null"]) await denied(as(s, `update events set ${set} where id=$1`, [e]), "permission denied")
  await denied(as(s, "update events set status='cancelled' where id=$1", [e]), "cancellation workflow")
  await denied(as(s, "update events set location='' where id=$1", [e]), "Venue")
  assertEquals((await as(s, "update events set title='New' where id=$1", [e])).rowCount, 1)
  assertEquals((await as(s, "delete from events where id=$1", [e])).rowCount, 0)
  await denied(as(w.owner, "delete from events where id=$1", [e]), "Only draft")
  const d = await w.ev("draft"); assertEquals((await as(w.owner, "delete from events where id=$1", [d])).rowCount, 1)
  await side("update events set start_date=now()-interval '3 hours', end_date=now()-interval '1 second' where id=$1", [e])
  await denied(as(s, "update events set end_date=now()+interval '5 days' where id=$1", [e]), "has ended")
  const ins = `insert into events(community_id,created_by,title,description,category,location,latitude,longitude,start_date,end_date,status,price)
    values ($1,$2,'N','D','Music',$3,1,1,now()+interval '1 day',now()+interval '2 days','published',0) returning created_by`
  assertEquals((await as(s, ins, [w.c, w.owner, "Hall"])).rows[0].created_by, s)
  await denied(as(s, ins, [w.c, s, " "]), "Venue")
})

// The organizer site saves with insert(...).select("id"), so the new row must also pass a read policy.
const create = (u: string | null, c: string, status = "draft") => as(u, `insert into events(community_id,title,description,category,location,latitude,longitude,start_date,end_date,status,price)
  values ($1,'New','D','Music','Hall',1,1,now()+interval '2 days',now()+interval '3 days',$2,0) returning id`, [c, status])
const RLS = 'new row violates row-level security policy for table "events"'

t("staff who may create events save drafts and publish, also in a hidden community", async () => {
  const w = await world()
  const co = await user("Co"); await w.grant(co, ["events.create", "events.view", "events.edit"])
  const only = await user("Only"); await w.grant(only, ["events.create"])
  for (const hidden of [false, true]) {
    await side("update communities set is_hidden=$2 where id=$1", [w.c, hidden])
    for (const u of [co, only, w.owner]) for (const status of ["draft", "published"]) {
      const { rows } = await create(u, w.c, status)
      assertEquals(rows.length, 1, `hidden=${hidden} ${status}`)
      assertEquals((await as(u, "select status from events where id=$1", [rows[0].id])).rows, [{ status }])
    }
  }
  const d = (await create(co, w.c)).rows[0].id
  assertEquals((await as(co, "update events set status='published' where id=$1 returning id", [d])).rowCount, 1)
  await denied(create(co, w.c, "cancelled"), "cannot be set directly")
})

t("nobody else can create an event, or see or delete another's draft", async () => {
  const w = await world(), other = await world(); const d = await w.ev("draft"), d2 = await w.ev("draft")
  const co = await user("Co"); await w.grant(co, ["events.create", "events.view", "events.edit"])
  const oneEvent = await user("One"); await w.grant(oneEvent, ["events.view", "events.edit"], d)
  const viewer = await user("View"); await w.grant(viewer, ["events.view"])
  const revoked = await user("Revoked"); const g1 = await w.grant(revoked, ["events.create"]); await side("update organizer_access_grants set revoked_at=now() where id=$1", [g1])
  const expired = await user("Expired"); const g2 = await w.grant(expired, ["events.create"]); await side("update organizer_access_grants set expires_at=now()-interval '1 minute' where id=$1", [g2])
  const suspended = await user("Suspended"); await w.grant(suspended, ["events.create"]); await side("update profiles set suspended_at=now() where id=$1", [suspended])
  const stranger = await user("Stranger")
  for (const status of ["draft", "published"]) {
    await denied(create(co, other.c, status), RLS)
    for (const u of [oneEvent, viewer, revoked, expired, suspended, stranger, other.owner]) await denied(create(u, w.c, status), RLS)
    await denied(create(null, w.c, status), "permission denied")
  }
  assertEquals((await one("select count(*)::int n from events where title='New' and community_id=any($1)", [[w.c, other.c]])).n, 0)

  const sees = async (u: string | null) => (await as(u, "select id from events where id=any($1)", [[d, d2]])).rowCount
  for (const u of [co, viewer, w.owner]) assertEquals(await sees(u), 2)
  assertEquals((await as(oneEvent, "select id from events where id=any($1)", [[d, d2]])).rows, [{ id: d }])
  for (const u of [revoked, expired, suspended, stranger, other.owner, null]) assertEquals(await sees(u), 0)

  assertEquals((await as(co, "delete from events where id=$1", [d])).rowCount, 0)
  await denied(as(co, "update events set community_id=$2 where id=$1", [d, other.c]), "permission denied")
  assertEquals((await as(w.owner, "delete from events where id=$1", [d])).rowCount, 1)
})

t("the read rule for new events gives the same answer for existing ones", async () => {
  const w = await world(), other = await world(); const ids = [await w.ev(), await w.ev("draft"), await other.ev("draft")]
  await side("update events set deleted_at=now() where id=$1", [ids[0]])
  const people = [w.owner, other.owner]
  for (const [perms, event] of [[["events.create"], null], [["events.view"], null], [["events.edit"], ids[1]]] as [string[], string | null][]) {
    const u = await user(); await w.grant(u, perms, event); people.push(u)
  }
  const { n, differ, yes } = await one(`select count(*)::int n, count(*) filter (where a is distinct from b)::int differ, count(*) filter (where b)::int yes from
    (select user_has_event_permission(u,e.id,'events.create') a, user_has_community_permission(u,e.community_id,'events.create') b
     from unnest($1::uuid[]) u, events e where e.id=any($2)) x`, [people, ids])
  assertEquals([n, differ, yes], [15, 0, 5])
})

t("discussions: moderators remove but never rewrite; the owner is protected; restrictions hold", async () => {
  const w = await world(); const e = await w.ev(); await q("update events set discussion_enabled=true where id=$1", [e])
  const m = await user("Mod"); await w.grant(m, ["events.view", "discussions.moderate"], e); const x = await user("Member")
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER')", [w.c, x])
  const post = async (u: string, text: string) => (await as(u, "insert into event_messages(event_id,user_id,content) values ($1,$2,$3) returning id", [e, u, text])).rows[0].id
  const a = await post(x, "hello"); const o = await post(w.owner, "welcome")
  assertEquals((await as(m, "update event_messages set content='forged' where id=$1", [a])).rowCount, 0)
  await denied(as(x, "update event_messages set user_id=$2 where id=$1", [a, m]), "permission denied")
  assertEquals((await as(x, "update event_messages set content='hi' where id=$1", [a])).rowCount, 1)
  assertEquals((await as(m, "delete from event_messages where id=$1", [o])).rowCount, 0)
  assertEquals((await as(m, "delete from event_messages where id=$1", [a])).rowCount, 1)
  assertEquals((await one("select actor_id from organizer_activity where action='discussion.message_removed' and target_id=$1", [a])).actor_id, m)
  await denied(as(m, "select restrict_from_discussion($1,$2)", [e, w.owner]), "owner cannot be restricted")
  await as(m, "select restrict_from_discussion($1,$2)", [e, x])
  await denied(post(x, "again"), "row-level security")
  await denied(post(await user(), "stranger"), "row-level security")
})

t("an owner cannot undo administrative state; hiding needs a clean community", async () => {
  const w = await world(); const e = await w.ev(); const a = await user("Admin"); await side("update profiles set is_admin=true where id=$1", [a])
  for (const s of ["is_hidden=true", "deletion_grace_started_at=null, closed_at=now()", "wallet_balance=5", "owner_id='" + a + "'", "is_hidden_before_deletion=false"]) {
    await denied(as(w.owner, `update communities set ${s} where id=$1`, [w.c]))
  }
  await denied(as(a, "update communities set is_hidden=true where id=$1", [w.c], "aal2"), "active event")
  await side("update events set status='cancelled' where id=$1", [e])
  assertEquals((await as(a, "update communities set is_hidden=true where id=$1", [w.c], "aal2")).rowCount, 1)
  await denied(as(a, "update communities set wallet_balance=1 where id=$1", [w.c], "aal2"))
})

t("ticket holders keep their ticket while the community is hidden or closing; strangers do not see it", async () => {
  const w = await world(); const e = await w.ev(); const k = await w.ticket(e); const x = await user()
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER')", [w.c, k.u])
  await q("update communities set is_hidden=true, deletion_grace_started_at=now() where id=$1", [w.c])
  const see = async (u: string) => (await as(u, "select (select count(*)::int from events where id=$1) e, (select count(*)::int from communities where id=$2) c, (select count(*)::int from registrations where event_id=$1) r", [e, w.c])).rows[0]
  assertEquals(await see(k.u), { e: 1, c: 1, r: 1 }); assertEquals(await see(x), { e: 0, c: 0, r: 0 })
  assertEquals((await scan(w.owner, k.qr)).code, "checked_in")
})

t("refund bookkeeping still updates events during closure, publishing does not", async () => {
  const w = await world(); const e = await w.ev(); const d = await w.ev("draft")
  await q("update communities set deletion_grace_started_at=now() where id=$1", [w.c])
  await q("update events set booked_count=1 where id=$1", [e]); await q("update events set status='completed' where id=$1", [e])
  await denied(q("update events set status='published' where id=$1", [d]), "closing or closed")
})

t("customers hear about venue and time changes once, members about a publication once", async () => {
  const w = await world(); const e = await w.ev("draft"); const m = await user("Member")
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'MEMBER')", [w.c, m])
  for (const s of ["published", "draft", "published"]) await as(w.owner, "update events set status=$2 where id=$1", [e, s])
  assertEquals((await one("select count(*)::int n from notifications where user_id=$1 and type='new_event'", [m])).n, 1)
  const k = await w.ticket(e)
  await as(w.owner, "update events set latitude=13.5 where id=$1", [e]); await as(w.owner, "update events set price=0, title='T2' where id=$1", [e])
  await as(w.owner, "update events set start_date=start_date+interval '1 hour' where id=$1", [e])
  const n = await q("select body from notifications where user_id=$1 and type='event_updated' order by created_at", [k.u])
  assertEquals(n.length, 2); assert(n[0].body.includes("map location")); assert(n[1].body.includes("IST"))
})

t("coupon permission can be limited to one event", async () => {
  const w = await world(); const [e1, e2] = [await w.ev("published", 10000), await w.ev("published", 10000)]; const s = await user(); await w.grant(s, ["coupons.manage"], e1)
  const save = async (scopes: unknown[]) => (await one("select save_coupon($1,null,'organizer',$2,$3) r", [s, JSON.stringify({ code: "C" + crypto.randomUUID().slice(0, 8), discount_type: "flat", discount_value: 100 }), JSON.stringify(scopes)])).r
  assert((await save([{ scope_type: "event", community_id: w.c, event_id: e1 }])).ok)
  assertEquals((await save([{ scope_type: "event", community_id: w.c, event_id: e2 }])).code, "forbidden_scope")
  assertEquals((await save([{ scope_type: "community", community_id: w.c, event_id: null }])).code, "forbidden_scope")
})

t("finance staff see masked bank details; the owner sees the full number", async () => {
  const w = await world(); const s = await user(); await w.grant(s, ["payout.view"])
  const b = (await one("insert into community_beneficiaries(community_id,account_holder,bank_account_number,bank_ifsc,label,cashfree_beneficiary_id) values ($1,'H','123456789012','HDFC0000001','L','b_'||gen_random_uuid()) returning id", [w.c])).id
  const cols = (await q("select column_name c from information_schema.columns where table_name='payout_transfers' and is_nullable='NO' and column_default is null")).map((r) => r.c)
  const vals: Record<string, unknown> = { community_id: w.c, beneficiary_id: b, total_amount: 100, status: "pending_confirmation", utr: "U" + Date.now(), payment_method: "bank_transfer", recorded_by_admin: w.owner, id: crypto.randomUUID() }
  const use = Object.keys(vals).filter((k) => cols.includes(k) || ["beneficiary_id", "utr", "total_amount", "status"].includes(k))
  await side(`insert into payout_transfers(${use}) values (${use.map((_, i) => "$" + (i + 1))})`, use.map((k) => vals[k]))
  const acct = async (u: string) => (await as(u, "select get_payout_transfers($1) r", [w.c])).rows[0].r[0].bank_details.bank_account_number
  assertEquals(await acct(s), "••••9012"); assertEquals(await acct(w.owner), "123456789012")
  assertEquals((await as(s, "select 1 from community_beneficiaries where community_id=$1", [w.c])).rowCount, 0)
})

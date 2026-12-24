// Shared helpers for the suites that run against a real, throwaway local Postgres.
import { assertRejects } from "jsr:@std/assert"
import pg from "npm:pg@8"
pg.types.setTypeParser(20, Number) // bigint paise: safe up to 2^53

const url = Deno.env.get("CHECKOUT_TEST_DB_URL") ?? ""
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(url)
if (url && !local) throw new Error("CHECKOUT_TEST_DB_URL must point at a local database")
const pool = local ? new pg.Pool({ connectionString: url, max: 20 }) : null
// deno-lint-ignore no-explicit-any
export const q = async (sql: string, a: unknown[] = []): Promise<any[]> => (await pool!.query(sql, a)).rows
export const one = async (sql: string, a: unknown[] = []) => (await q(sql, a))[0]

/** Runs statements exactly as PostgREST would for this signed-in person. */
export async function as(sub: string | null, sql: string, a: unknown[] = [], aal = "aal1") {
  const c = await pool!.connect()
  // "aal2-old": signed in with the authenticator, but an hour ago.
  const amr = aal === "aal1" ? [] : [{ method: "totp", timestamp: Math.floor(Date.now() / 1000) - (aal === "aal2-old" ? 3600 : 0) }]
  try {
    await c.query("begin")
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(sub ? { sub, role: "authenticated", aal: aal.slice(0, 4), amr } : { role: "anon" })])
    await c.query(`set local role ${sub ? "authenticated" : "anon"}`)
    const r = await c.query(sql, a)
    await c.query("commit")
    return r
  } catch (e) { await c.query("rollback"); throw e } finally { c.release() }
}
export const denied = (p: Promise<unknown>, msg = "") => assertRejects(() => p, Error, msg)
export const can = async (u: string, e: string, p: string) => (await one("select user_has_event_permission($1,$2,$3) r", [u, e, p])).r

export async function user(name = "u") {
  const id = crypto.randomUUID()
  await q("insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())", [id, `${id}@example.test`])
  await q("insert into profiles(id,email,first_name) values ($1,$2,$3) on conflict (id) do update set first_name=excluded.first_name", [id, `${id}@example.test`, name])
  return id
}
export async function side(sql: string, a: unknown[]) {
  const c = await pool!.connect()
  try { await c.query("begin"); await c.query("set local session_replication_role=replica"); await c.query(sql, a); await c.query("commit") }
  catch (e) { await c.query("rollback"); throw e }
  finally { c.release() }
}
export async function world() {
  const owner = await user("Owner")
  const c = (await one("insert into communities(name,description,owner_id,verification_status) values ($1,'T',$2,'verified') returning id", [`C ${owner}`, owner])).id
  await q("insert into community_members(community_id,user_id,role) values ($1,$2,'OWNER') on conflict do nothing", [c, owner])
  const ev = async (status = "published", price = 0) => (await one(
    `insert into events(community_id,title,description,category,location,latitude,longitude,start_date,end_date,status,price,capacity,created_by)
     values ($1,'E','D','Music','Venue',12.9,77.6,now()+interval '2 days',now()+interval '3 days',$2,$3,50,$4) returning id`, [c, status, price, owner])).id
  const grant = async (u: string, perms: string[], event: string | null = null) => (await one(
    "insert into organizer_access_grants(community_id,event_id,email,user_id,permissions,granted_by) values ($1,$2,$3,$4,$5,$6) returning id",
    [c, event, `${u}@example.test`, u, perms, owner])).id
  const ticket = async (event: string, status = "confirmed") => {
    const u = await user("Guest"); const qr = crypto.randomUUID()
    const r = await one("insert into registrations(event_id,user_id,status,qr_code) values ($1,$2,$3,$4) returning id", [event, u, status, qr])
    return { u, qr, id: r.id as string }
  }
  return { owner, c, ev, grant, ticket }
}
export const scan = async (actor: string, qr: string | null, o: { reg?: string; event?: string; c?: string } = {}) =>
  (await one("select scan_ticket($1,$2,$3,$4,$5) r", [actor, qr, o.reg ?? null, o.event ?? null, o.c ?? null])).r
export const t = (name: string, fn: () => Promise<void>) => Deno.test({ name, fn, ignore: !local, sanitizeOps: false, sanitizeResources: false })

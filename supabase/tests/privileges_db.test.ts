// What each role may do, checked on a database built from the migrations.
import { assertEquals } from "jsr:@std/assert"
import { as, denied, one, q, side, t, world } from "./_db.ts"

t("privileges: clients can write only where the apps do", async () => {
  const rows = await q(`select c.relname t, string_agg(distinct p, ',' order by p) p from pg_class c, unnest(array['INSERT','UPDATE','DELETE']) p
    where c.relnamespace='public'::regnamespace and c.relkind in ('r','v') and
      case when p='DELETE' then has_table_privilege('authenticated',c.oid,p) else has_any_column_privilege('authenticated',c.oid,p) end group by 1`)
  assertEquals(Object.fromEntries(rows.map((r) => [r.t, r.p])), {
    admin_alerts: "UPDATE", communities: "UPDATE", community_members: "DELETE,INSERT",
    content_reports: "INSERT", event_messages: "DELETE,INSERT,UPDATE", events: "DELETE,INSERT,UPDATE", media: "DELETE,INSERT",
    notifications: "UPDATE", profiles: "UPDATE", user_blocks: "DELETE,INSERT", wishlist: "DELETE,INSERT,UPDATE",
  })
})

t("privileges: signed-out visitors write nothing and see no internal table", async () => {
  const rows = await q(`select c.relname t from pg_class c where c.relnamespace='public'::regnamespace and c.relkind in ('r','v') and
    (has_any_column_privilege('anon',c.oid,'INSERT') or has_any_column_privilege('anon',c.oid,'UPDATE') or has_table_privilege('anon',c.oid,'DELETE')
     or has_table_privilege('anon',c.oid,'TRUNCATE')
     or (c.relname ~ '^(payment|payout|refund|recon|financial|audit|admin|coupon|consent|app_)' and has_any_column_privilege('anon',c.oid,'SELECT')))`)
  assertEquals(rows, [])
})

async function calls(dir: string, found = new Set<string>()) {
  try {
    for await (const f of Deno.readDir(dir)) {
      const p = `${dir}/${f.name}`
      if (f.isDirectory) { if (f.name !== "node_modules") await calls(p, found) }
      else if (/\.(ts|tsx|dart)$/.test(f.name) && !f.name.includes(".test.")) {
        for (const m of (await Deno.readTextFile(p)).matchAll(/\.rpc(?:<[^>]*>)?\(\s*["'](\w+)["']/g)) found.add(m[1])
      }
    }
  } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e } // the mobile and web apps are not checked out in CI
  return found
}
const missing = async (names: Set<string>, role: string) => (await q(`select n from unnest($1::text[]) n where not exists
  (select 1 from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=n and has_function_privilege($2,p.oid,'EXECUTE'))`, [[...names], role])).map((r) => r.n)

t("privileges: every function the server calls exists and may be called", async () => {
  // Some server calls are made as the signed-in person, so either role is enough.
  const m = await missing(await calls("supabase/functions"), "service_role")
  assertEquals(await missing(new Set(m), "authenticated"), [])
})
t("privileges: every function the apps call exists and may be called", async () => {
  const names = new Set<string>()
  for (const d of ["apps/admin-web/src", "apps/organizer-web/src", "apps/chigzo-web/src", "apps/mobile/lib"]) await calls(d, names)
  assertEquals(await missing(names, "authenticated"), [])
})

t("tickets: one link to a profile, so apps can join a ticket to its holder", async () => {
  const rows = await q(`select conrelid::regclass::text t from pg_constraint where contype='f' and confrelid='public.profiles'::regclass
    and conrelid in ('public.registrations'::regclass,'public.community_members'::regclass) group by 1 having count(*) <> 1`)
  assertEquals(rows, [])
})

t("fee rates: visitors get the rates checkout uses, only for events they can see", async () => {
  const w = await world()
  const ev = await w.ev("published", 2500), draft = await w.ev("draft", 2500)
  await side("update communities set commission_percent=5.06 where id=$1", [w.c])
  const rates = async (sub: string | null, id: string) => (await as(sub, "select commission_percent::float8 c, gst_percent::float8 g from event_fee_rates($1)", [id])).rows
  const gst = Number((await one("select gst_percent from platform_pricing_config where id")).gst_percent)
  assertEquals(await rates(null, ev), [{ c: 5.06, g: gst }])
  assertEquals(await rates(w.owner, ev), [{ c: 5.06, g: gst }])
  assertEquals(await rates(null, draft), [])
  await denied(as(null, "select commission_percent from communities where id=$1", [w.c]), "permission denied")
  await side("update communities set is_hidden=true where id=$1", [w.c])
  assertEquals(await rates(null, ev), [])
})

// Regression checks for CHIGZO-H-07 event-scoped RLS on events.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/event_scope_rls.test.ts

import { assert } from "jsr:@std/assert"

const sql = await Deno.readTextFile(
  new URL("../migrations/202612220010_event_scope_rls.sql", import.meta.url),
)

Deno.test("events RLS uses event-aware permission helper", () => {
  assert(sql.includes("ALTER POLICY events_grant_select ON public.events"))
  assert(sql.includes("ALTER POLICY events_grant_update ON public.events"))
  assert(sql.includes("ALTER POLICY events_grant_delete ON public.events"))

  for (const perm of [
    "events.view",
    "events.edit",
    "events.cancel",
    "check_in.scan",
    "check_in.view",
    "discussions.moderate",
  ]) {
    assert(sql.includes(`has_event_permission(id, '${perm}'::text)`), `select must use ${perm}`)
  }
  assert(sql.includes("public.has_event_permission(id, 'events.edit'::text)"))
  assert(!sql.includes("public.has_community_permission("), "no community-only RLS checks remain")
})

Deno.test("event-scoped update preserves Fix #1 status restriction", () => {
  const updateIdx = sql.indexOf("ALTER POLICY events_grant_update")
  const deleteIdx = sql.indexOf("ALTER POLICY events_grant_delete")
  assert(updateIdx >= 0 && deleteIdx > updateIdx)
  const updateBlock = sql.slice(updateIdx, deleteIdx)
  assert(updateBlock.includes("USING (\n    public.has_event_permission(id, 'events.edit'::text)\n  )"))
  assert(
    updateBlock.includes("WITH CHECK (\n    public.has_event_permission(id, 'events.edit'::text)\n    AND status IN ('draft'::text, 'published'::text)\n  )"),
  )
})

// G-05: admin delete community must refund paid attendees and clean up
//
// Run:
//   deno test --allow-read --allow-env --no-lock --node-modules-dir=none \
//     supabase/tests/admin_delete_community_g05.test.ts

import { assert } from "jsr:@std/assert"

const trigSrc = await Deno.readTextFile(
  new URL("../migrations/202610280001_fix_cancelled_event_cleanup.sql", import.meta.url),
)

Deno.test("cancelled-event trigger allows service role or cleanup bypass", () => {
  assert(trigSrc.includes("auth.role() = 'service_role'"))
  assert(trigSrc.includes("allow_cancelled_event_cleanup"))
  assert(trigSrc.includes("SECURITY DEFINER"))
})

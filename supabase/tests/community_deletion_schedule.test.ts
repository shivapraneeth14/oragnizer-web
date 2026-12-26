// Community deletion scheduling (30-day grace) tests
//
// Run:
//   deno test --allow-read --allow-env --no-lock --node-modules-dir=none \
//     supabase/tests/community_deletion_schedule.test.ts

import { assert } from "jsr:@std/assert"

const mig = await Deno.readTextFile(
  new URL("../migrations/202610280002_community_deletion_grace.sql", import.meta.url),
)

Deno.test("communities have grace columns and claim RPC", () => {
  assert(mig.includes("deletion_grace_started_at"))
  assert(mig.includes("deletion_purging_at"))
  assert(mig.includes("claim_due_community_deletions"))
  assert(mig.includes("FOR UPDATE SKIP LOCKED"))
})


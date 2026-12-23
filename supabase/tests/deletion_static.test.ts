// Static regression tests for the deletion/purge/admin code paths.
// Run: deno test supabase/tests/deletion_static.test.ts

import { assertEquals } from "jsr:@std/assert"
import {
  daysRemaining,
  deletionDueAt,
  GRACE_DAYS,
} from "../../apps/admin-web/src/lib/deletion.ts"

const DAY_MS = 24 * 60 * 60 * 1000


Deno.test("admin daysRemaining matches GRACE_DAYS boundaries", () => {
  assertEquals(GRACE_DAYS, 30)
  const start = "2026-10-01T00:00:00.000Z"
  const startMs = new Date(start).getTime()

  assertEquals(deletionDueAt(start).toISOString(), "2026-10-31T00:00:00.000Z")
  assertEquals(daysRemaining(start, startMs), 30)
  assertEquals(daysRemaining(start, startMs + 29 * DAY_MS), 1)
  assertEquals(daysRemaining(start, startMs + 30 * DAY_MS - 1), 1)
  assertEquals(daysRemaining(start, startMs + 30 * DAY_MS), 0)
  assertEquals(daysRemaining(start, startMs + 31 * DAY_MS), 0)
})

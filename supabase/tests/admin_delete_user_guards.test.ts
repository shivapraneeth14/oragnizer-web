// Regression checks for CHIGZO-H-04 admin grace-deletion guard bypass.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/admin_delete_user_guards.test.ts

import { assert, assertEquals } from "jsr:@std/assert"

const src = await Deno.readTextFile(
  new URL("../functions/admin-delete-user/index.ts", import.meta.url),
)
const deleteAccount = await Deno.readTextFile(
  new URL("../functions/delete-account/index.ts", import.meta.url),
)

Deno.test("admin-delete-user payment guards traverse registrations, never payments.user_id", () => {
  assert(
    !/\.from\("payments"\)\s*\.select\("id"\)\s*\.eq\("user_id"/.test(src),
    "must not query nonexistent payments.user_id",
  )
  const scopedPayments = src.match(
    /\.from\("payments"\)\s*\.select\("id,\s*registrations!inner\(user_id\)"\)\s*\.eq\("registrations\.user_id",\s*userId\)/g,
  )
  assertEquals(scopedPayments?.length, 3, "pending + refund-claim + refund-status guards must be scoped")
  // Keep parity with the self-delete guard query shape.
  const selfScoped = deleteAccount.match(
    /\.from\("payments"\)\s*\.select\("id,\s*registrations!inner\(user_id\)"\)\s*\.eq\("registrations\.user_id",\s*userId\)/g,
  )
  assertEquals(selfScoped?.length, 3)
})

Deno.test("admin-delete-user guard queries fail closed on PostgREST errors", () => {
  for (const errVar of [
    "ownedErr",
    "upcomingErr",
    "pendingErr",
    "refundClaimErr",
    "refundStatusErr",
    "teamErr",
    "profileErr",
  ]) {
    assert(src.includes(`if (${errVar}) throw ${errVar}`), `${errVar} must fail closed`)
  }
})

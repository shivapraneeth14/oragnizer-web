// Regression checks for CHIGZO-M-02: manual refunds are platform-admin only.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/admin_only_refunds.test.ts

import { assert } from "jsr:@std/assert"

const read = (path: string) => Deno.readTextFile(new URL(`../${path}`, import.meta.url))

const mig = await read("migrations/202612220011_retire_legacy_refunds_permission.sql")
const issueRefund = await read("functions/issue-refund/index.ts")
const contacts = await read("functions/organizer-contacts/index.ts")

Deno.test("refunds.manage is platform-admin only in permission helper", () => {
  assert(mig.includes("p_permission <> 'refunds.manage'"))
  assert(mig.includes("WHERE p.id = p_user_id AND p.is_admin = TRUE"))
  // Legacy role lists must no longer include refunds.manage.
  const helper = mig.slice(
    mig.indexOf("CREATE OR REPLACE FUNCTION public.user_has_community_permission"),
    mig.indexOf("CREATE OR REPLACE FUNCTION public.cancel_registration_and_claim_refund"),
  )
  const roleBlocks = helper.slice(helper.indexOf("cm.role = 'OWNER'"), helper.indexOf("OR EXISTS (\n          SELECT 1 FROM public.organizer_access_grants"))
  assert(!roleBlocks.includes("refunds.manage"), "legacy roles must not grant refunds.manage")
  assert(helper.includes("p_permission <> 'refunds.manage'"))
})

Deno.test("manual refund RPC requires platform admin", () => {
  const rpc = mig.slice(mig.indexOf("CREATE OR REPLACE FUNCTION public.cancel_registration_and_claim_refund"))
  assert(rpc.includes("WHERE p.id = p_caller_id AND p.is_admin = TRUE"))
  assert(rpc.includes("Authorize: platform admin only"))
})

Deno.test("issue-refund edge checks admin before payment lookup", () => {
  assert(issueRefund.includes("callerProfile?.is_admin !== true"))
  assert(issueRefund.includes("Only platform administrators can issue refunds."))
  assert(!issueRefund.includes("userHasCommunityPermission"))
  const adminCheckAt = issueRefund.indexOf("callerProfile?.is_admin !== true")
  const paymentLookupAt = issueRefund.indexOf('.from("payments")')
  assert(adminCheckAt >= 0 && paymentLookupAt > adminCheckAt, "admin check must run before payment lookup")
})

Deno.test("organizer-contacts no longer carries dead refunds.manage visibility", () => {
  assert(!contacts.includes("refunds.manage"))
})

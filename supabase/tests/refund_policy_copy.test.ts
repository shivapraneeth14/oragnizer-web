// Regression checks for CHIGZO-H-08 refund policy copy/version alignment.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/refund_policy_copy.test.ts

import { assert } from "jsr:@std/assert"

const root = new URL("../../", import.meta.url)
const read = (path: string) => Deno.readTextFile(new URL(path, root))

// The mobile and customer web apps are separate repositories and are not checked out in CI.
const here = (dir: string) => { try { return Deno.statSync(new URL(dir, root)).isDirectory } catch { return false } }
const siblings = here("apps/mobile/lib") && here("apps/chigzo-web/src")

const VERSION = "2026-12-24"

Deno.test("transaction policy version is synchronized across server and clients", { ignore: !siblings }, async () => {
  const server = await read("supabase/functions/_shared/consent.ts")
  const mobile = await read("apps/mobile/lib/legal_content.dart")
  const web = await read("apps/chigzo-web/src/lib/policy-text.ts")
  assert(server.includes(`TRANSACTION_POLICY_VERSION = "${VERSION}"`))
  assert(mobile.includes(`transactionPolicyVersion = '${VERSION}'`))
  assert(web.includes(`TRANSACTION_POLICY_VERSION = "${VERSION}"`))
})

Deno.test("mobile legal copy matches fee-kept policy", { ignore: !siblings }, async () => {
  const mobile = await read("apps/mobile/lib/legal_content.dart")
  assert(mobile.includes("If the organizer cancels the event, the ticket price is refunded and the platform fee is kept."))
  assert(!mobile.includes("you get the full amount back"))
})

Deno.test("chigzo-web cancellation copy matches fee-kept policy", { ignore: !siblings }, async () => {
  const policy = await read("apps/chigzo-web/src/lib/policy-text.ts")
  const page = await read("apps/chigzo-web/src/app/legal/cancellation/page.tsx")
  assert(policy.includes("the ticket price is refunded via the payment provider (Razorpay), the platform fee is kept"))
  assert(!policy.includes("full amount"))
  assert(page.includes("refund of the ticket price only"))
  assert(page.includes("platform fee is kept and is not refunded"))
  assert(!page.includes("full amount is returned"))
})

Deno.test("organizer legal fee copy remains aligned with fee-kept policy", async () => {
  const org = await read("apps/organizer-web/src/legal/fee-sections.tsx")
  assert(org.includes("refunded the ticket price only"))
  assert(org.includes("platform fee is not refunded"))
})

Deno.test("backend comments no longer promise fee-included full refund for organizer cancellation", async () => {
  const issueRefund = await read("supabase/functions/issue-refund/index.ts")
  const refunds = await read("supabase/functions/_shared/refunds.ts")
  const cancelRegistration = await read("supabase/functions/cancel-registration/index.ts")
  const reconcile = await read("supabase/functions/reconcile-payments/index.ts")
  assert(issueRefund.includes("the ticket price is refunded and the platform fee is kept"))
  assert(!issueRefund.includes("FULL amount goes back to the customer"))
  assert(!refunds.includes("organizer-cancellation refund retries the full amount"))
  assert(!cancelRegistration.includes("where the full amount is refunded and the fee record is zeroed"))
  assert(!reconcile.includes("organizer-cancellation refund retries the full amount"))
})

// Contract tests for the per-transaction acknowledgement flow.
// Run: deno test --allow-read --allow-env --no-lock --node-modules-dir=none supabase/tests

import { assert, assertEquals } from "jsr:@std/assert"
import {
  checkPolicyAcknowledgement,
  isValidConsentSource,
  TRANSACTION_POLICY_VERSION,
} from "../functions/_shared/consent.ts"
import { DELETION_POLICY_VERSION } from "../functions/_shared/deletion.ts"

async function read(path: string): Promise<string> {
  return await Deno.readTextFile(new URL(path, import.meta.url))
}

const createPayment = await read("../functions/create-payment/index.ts")
const cancelRegistration = await read("../functions/cancel-registration/index.ts")
const deleteAccount = await read("../functions/delete-account/index.ts")
const cancelAccountDeletion = await read("../functions/cancel-account-deletion/index.ts")

const webPolicy = await read("../../apps/chigzo-web/src/lib/policy-text.ts")
const webBooking = await read("../../apps/chigzo-web/src/components/booking/booking-panel.tsx")
const webProfile = await read("../../apps/chigzo-web/src/components/profile/profile-client.tsx")
const webSession = await read("../../apps/chigzo-web/src/components/session-provider.tsx")

const mobileLegal = await read("../../apps/mobile/lib/legal_content.dart")
const mobileEvent = await read("../../apps/mobile/lib/screens/event_detail_screen.dart")
const mobileProfile = await read("../../apps/mobile/lib/screens/profile_screen.dart")
const mobileShell = await read("../../apps/mobile/lib/screens/main_shell.dart")

const smoke1 = await read("../../scripts/stage6_phase1_smoke_test.ts")
const smoke5 = await read("../../scripts/stage5_e2e_integration_test.ts")
const smoke2 = await read("../../scripts/stage6_phase2_smoke_test.ts")

Deno.test("acknowledgement validation is strict and source is audit-only", () => {
  const good = {
    policy_acknowledged: true,
    policy_version: TRANSACTION_POLICY_VERSION,
    source: "web",
  }
  assertEquals(checkPolicyAcknowledgement(good, TRANSACTION_POLICY_VERSION), { ok: true, source: "web" })
  assertEquals(checkPolicyAcknowledgement({ ...good, source: "mobile" }, TRANSACTION_POLICY_VERSION), { ok: true, source: "mobile" })

  assert(!checkPolicyAcknowledgement({ ...good, policy_acknowledged: false }, TRANSACTION_POLICY_VERSION).ok)
  assert(!checkPolicyAcknowledgement({ ...good, policy_version: "old" }, TRANSACTION_POLICY_VERSION).ok)
  assert(!checkPolicyAcknowledgement({ ...good, source: "unknown" }, TRANSACTION_POLICY_VERSION).ok)
  assert(!isValidConsentSource("unknown"))

  const deletionGood = {
    consent_accepted: true,
    policy_version: DELETION_POLICY_VERSION,
    source: "mobile",
  }
  assertEquals(
    checkPolicyAcknowledgement(deletionGood, DELETION_POLICY_VERSION, "consent_accepted"),
    { ok: true, source: "mobile" },
  )
  assert(!checkPolicyAcknowledgement({ ...deletionGood, source: "unknown" }, DELETION_POLICY_VERSION, "consent_accepted").ok)
})

Deno.test("policy versions match across server, web and mobile", () => {
  assertEquals(TRANSACTION_POLICY_VERSION, "2026-11-20")
  assertEquals(DELETION_POLICY_VERSION, "2026-11-20")
  assert(webPolicy.includes(`export const TRANSACTION_POLICY_VERSION = "${TRANSACTION_POLICY_VERSION}"`))
  assert(webPolicy.includes(`export const DELETION_POLICY_VERSION = "${DELETION_POLICY_VERSION}"`))
  assert(mobileLegal.includes(`const String transactionPolicyVersion = '${TRANSACTION_POLICY_VERSION}'`))
  assert(mobileLegal.includes(`const String deletionPolicyVersion = '${DELETION_POLICY_VERSION}'`))
})

Deno.test("payment requires and stores a per-payment acknowledgement", () => {
  assert(createPayment.includes("checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)"))
  assert(createPayment.includes('action: "payment_policy_ack"'))
  assert(createPayment.includes("policy_version: TRANSACTION_POLICY_VERSION"))
  assert(createPayment.includes("source: ackSource"))
  assert(createPayment.includes("payment_ack_write_failed"))

  const ackAt = createPayment.indexOf("recordPaymentAcknowledgement(persistedPaymentId")
  const orderAt = createPayment.indexOf("const order = await createRazorpayOrder")
  assert(ackAt >= 0 && orderAt >= 0 && ackAt < orderAt, "proof must exist before a live order")
})

Deno.test("cancellation requires and stores a per-registration acknowledgement", () => {
  assert(cancelRegistration.includes("checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)"))
  assert(cancelRegistration.includes('action: "cancellation_policy_ack"'))
  assert(cancelRegistration.includes("policy_version: TRANSACTION_POLICY_VERSION"))
  assert(cancelRegistration.includes("source: ackSource"))
  assert(cancelRegistration.includes("Could not record your acknowledgement"))
})

Deno.test("deletion validates before idempotency and stores proof; keep-account records source", () => {
  const validationIndex = deleteAccount.indexOf("checkPolicyAcknowledgement(body, DELETION_POLICY_VERSION")
  const idempotentIndex = deleteAccount.indexOf("if (existing?.deletion_grace_started_at)")
  assert(validationIndex >= 0 && idempotentIndex >= 0 && validationIndex < idempotentIndex)
  assert(deleteAccount.includes('action: "deletion_requested"'))
  assert(deleteAccount.includes("policy_version: DELETION_POLICY_VERSION"))
  assert(deleteAccount.includes("source: ackSource"))
  assert(deleteAccount.includes("if (auditError) throw auditError"))
  const auditAt = deleteAccount.indexOf('action: "deletion_requested"')
  const graceAt = deleteAccount.indexOf("deletion_grace_started_at: now")
  assert(auditAt >= 0 && graceAt >= 0 && auditAt < graceAt, "proof must exist before grace starts")

  assert(cancelAccountDeletion.includes("isValidConsentSource(body?.source)"))
  assert(cancelAccountDeletion.includes('action: "deletion_cancelled"'))
  assert(cancelAccountDeletion.includes("details: { source }"))
})

Deno.test("web shows full text and tick for pay, cancel and delete", () => {
  assert(webBooking.includes("CANCELLATION_POLICY_TEXT"))
  assert(webBooking.includes("TRANSACTION_TICK_LABEL"))
  assert(webBooking.includes("disabled={!policyAck || busy}"))
  assert(webBooking.includes("policy_version: TRANSACTION_POLICY_VERSION"))
  assert(webBooking.includes('source: "web"'))

  assert(webProfile.includes("DELETION_POLICY_TEXT"))
  assert(webProfile.includes("DELETION_TICK_LABEL"))
  assert(webProfile.includes("disabled={!deleteAck || deleting}"))
  assert(webProfile.includes("policy_version: DELETION_POLICY_VERSION"))
  assert(webProfile.includes('source: "web"'))

  assert(webSession.includes('body: { source: "web" }'))
})

Deno.test("mobile shows full text and tick for pay, cancel and delete", () => {
  assert(mobileLegal.includes("const String cancellationPolicyText"))
  assert(mobileLegal.includes("const String deletionPolicyText"))
  assert(mobileEvent.includes("cancellationPolicyText"))
  assert(mobileEvent.includes("'policy_version': transactionPolicyVersion"))
  assert(mobileEvent.includes("'source': 'mobile'"))
  assert(mobileEvent.includes("? () => Navigator.of(context).pop(true)"))

  assert(mobileProfile.includes("deletionPolicyText"))
  assert(mobileProfile.includes("'policy_version': deletionPolicyVersion"))
  assert(mobileProfile.includes("_acknowledged ? () => Navigator.pop(context, true) : null"))
  assert(mobileProfile.includes("'source': 'mobile'"))
  assert(mobileShell.includes("'source': 'mobile'"))
})

Deno.test("smoke scripts send the acknowledgement fields", () => {
  for (const src of [smoke1, smoke5, smoke2]) {
    assert(src.includes("policy_acknowledged: true"))
    assert(src.includes('policy_version: "2026-11-20"'))
    assert(src.includes('source: "web"'))
  }
})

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

Deno.test("transaction and deletion versions are distinct from sign-in consent", () => {
  assertEquals(TRANSACTION_POLICY_VERSION, "2026-12-22")
  assertEquals(DELETION_POLICY_VERSION, "2026-11-20")
})

Deno.test("payment requires and stores a per-payment acknowledgement", () => {
  assert(createPayment.includes("checkPolicyAcknowledgement(body, TRANSACTION_POLICY_VERSION)"))
  assert(createPayment.includes('action: "payment_policy_ack"'))
  assert(createPayment.includes("policy_version: TRANSACTION_POLICY_VERSION"))
  assert(createPayment.includes("source: ack.source"))
  assert(createPayment.includes("if (ackError) throw ackError"))

  const ackAt = createPayment.indexOf("await recordPaymentAcknowledgement(paymentId")
  const orderAt = createPayment.indexOf("createProviderOrder(order, paymentId, registrationId)")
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

Deno.test("smoke scripts send the acknowledgement fields", () => {
  for (const src of [smoke1, smoke5, smoke2]) {
    assert(src.includes("policy_acknowledged: true"))
    assert(src.includes('policy_version: "2026-12-22"'))
    assert(src.includes('source: "web"'))
  }
})

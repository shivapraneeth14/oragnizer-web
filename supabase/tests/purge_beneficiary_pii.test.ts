// Regression checks for CHIGZO-H-06 community beneficiary PII purge.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/purge_beneficiary_pii.test.ts

import { assert } from "jsr:@std/assert"

const src = await Deno.readTextFile(
  new URL("../functions/purge-deleted-accounts/index.ts", import.meta.url),
)

Deno.test("community purge updates real community_beneficiaries columns", () => {
  assert(!/\baccount_holder_name\b/.test(src), "must not reference phantom beneficiary column: account_holder_name")
  assert(!/\baccount_number\b/.test(src), "must not reference phantom beneficiary column: account_number")
  assert(!/\bifsc_code\b/.test(src), "must not reference phantom beneficiary column: ifsc_code")
  assert(!/\bupi_id\b/.test(src), "must not reference phantom beneficiary column: upi_id")
  assert(src.includes("account_holder: \"[redacted]\""))
  assert(src.includes("bank_account_number: \"[redacted]\""))
  assert(src.includes("bank_ifsc: \"[redacted]\""))
  assert(src.includes("label: \"\""))
  assert(src.includes("is_active: false"))
})

Deno.test("community purge verifies real beneficiary columns and fails closed on errors", () => {
  assert(src.includes(".select(\"account_holder, bank_account_number, bank_ifsc, label, is_active\")"))
  assert(src.includes("if (verifyErr)"))
  assert(src.includes("throw verifyErr"))
  assert(src.includes("account_holder !== \"[redacted]\""))
  assert(src.includes("bank_account_number !== \"[redacted]\""))
  assert(src.includes("bank_ifsc !== \"[redacted]\""))
  assert(src.includes("is_active !== false"))
  assert(src.includes("beneficiary_anonymization_failed"))
})

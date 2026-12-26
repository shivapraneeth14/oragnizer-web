// Regression checks for CHIGZO-M-04: age/content attestations must be strict booleans.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/create_community_attestation.test.ts

import { assert } from "jsr:@std/assert"

const src = await Deno.readTextFile(
  new URL("../functions/create-community/index.ts", import.meta.url),
)

Deno.test("create-community requires strict boolean true for legal attestations", () => {
  assert(src.includes("if (agree18 !== true) errors.push(\"You must confirm you are 18 years or older.\")"))
  assert(src.includes("if (agreeContent !== true) errors.push(\"You must agree to the content guidelines.\")"))
  const requiredBlock = src.slice(
    src.indexOf("const required:"),
    src.indexOf("for (const [value, message] of required)"),
  )
  assert(!requiredBlock.includes("agree18"))
  assert(!requiredBlock.includes("agreeContent"))
  assert(!src.includes('const missing = typeof value === "string" ? !value.trim() : !value'))
})

Deno.test("create-community required text fields reject non-strings", () => {
  assert(src.includes('const missing = typeof value !== "string" || !value.trim()'))
  for (const field of [
    "community_name",
    "category",
    "description",
    "country",
    "state",
    "city",
    "contact_email",
    "contact_phone",
    "rules",
  ]) {
    assert(requiredBlockIncludes(field), `required field missing: ${field}`)
  }
})

function requiredBlockIncludes(field: string): boolean {
  const requiredBlock = src.slice(
    src.indexOf("const required:"),
    src.indexOf("for (const [value, message] of required)"),
  )
  return new RegExp(`\\[\\s*${field}\\s*,`).test(requiredBlock)
}

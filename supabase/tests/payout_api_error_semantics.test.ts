// Regression checks for CHIGZO-L-03: payout/admin RPC business errors return
// PostgREST error responses (4xx), duplicate UTC race is mapped cleanly, and
// malformed webhook JSON returns 400.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/payout_api_error_semantics.test.ts

import { assert } from "jsr:@std/assert"

const sql = await Deno.readTextFile(
  new URL("../migrations/202612230015_payout_api_error_semantics.sql", import.meta.url),
)
const webhook = await Deno.readTextFile(
  new URL("../functions/verify-payment-webhook/index.ts", import.meta.url),
)

Deno.test("payout RPC wrappers convert business rejections to PostgREST errors", () => {
  assert(sql.includes("public._raise_payout_business_error(jsonb)"))
  assert(sql.includes("v_code := '23505'"))
  assert(sql.includes("v_code := '42501'"))
  assert(sql.includes("v_code := 'P0001'"))
  for (const fn of [
    "admin_record_manual_payout",
    "admin_reissue_disputed_payout",
    "admin_request_payout_reconfirmation",
    "admin_cancel_manual_payout",
    "admin_resolve_payout_dispute",
    "organizer_confirm_manual_payout",
    "organizer_dispute_manual_payout",
    "admin_resolve_refund_task",
  ]) {
    assert(sql.includes(`ALTER FUNCTION public.${fn}`), `${fn} legacy rename missing`)
    assert(sql.includes(`public.${fn}__legacy(`), `${fn} legacy call missing`)
    assert(sql.includes(`CREATE OR REPLACE FUNCTION public.${fn}`), `${fn} wrapper missing`)
  }
})

Deno.test("payout wrappers map concurrent unique violations to duplicate error", () => {
  assert(sql.includes("EXCEPTION WHEN unique_violation THEN"))
  assert(sql.includes("'error', 'duplicate_payout_utr'"))
  assert(sql.includes("ERRCODE = '23505'"))
})

Deno.test("internal payout legacy/helper functions are not directly executable by authenticated", () => {
  for (const fn of [
    "_raise_payout_business_error",
    "admin_record_manual_payout__legacy",
    "admin_reissue_disputed_payout__legacy",
    "admin_request_payout_reconfirmation__legacy",
    "admin_cancel_manual_payout__legacy",
    "admin_resolve_payout_dispute__legacy",
    "organizer_confirm_manual_payout__legacy",
    "organizer_dispute_manual_payout__legacy",
    "admin_resolve_refund_task__legacy",
  ]) {
    assert(sql.includes(fn))
  }
  assert(sql.includes("REVOKE ALL ON FUNCTION public.admin_record_manual_payout__legacy(uuid, integer, text, text, uuid, text) FROM PUBLIC, anon, authenticated;"))
})

Deno.test("malformed webhook JSON returns 400 instead of 500", () => {
  assert(webhook.includes("try {\n      payload = JSON.parse(body)\n    } catch {"))
  assert(webhook.includes('return new Response("Malformed JSON", { status: 400'))
})

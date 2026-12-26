// Static regression checks for CHIGZO-H-01 financial RPC authorization.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/financial_rpc_authz.test.ts

import { assert } from "jsr:@std/assert"

const sql = await Deno.readTextFile(
  new URL("../migrations/202612220009_financial_rpc_authz_hardening.sql", import.meta.url),
)

Deno.test("financial RPC auth is fail-closed and does not use NULL-prone claim fallbacks", () => {
  assert(!sql.includes("current_setting('request.jwt.claim.role'"), "no raw claim-setting role fallback")
  assert(!sql.includes("auth.jwt()"), "use auth.role() instead of direct auth.jwt role parsing")
  assert(sql.includes("public.is_admin_user() IS TRUE"), "explicit TRUE admin check")
  assert(sql.includes("public.is_community_finance_reader(p_community_id) IS TRUE"), "explicit TRUE finance reader check")
  assert(sql.includes("COALESCE(auth.role(), '') = 'service_role'"), "service_role check cannot return NULL")
  assert(sql.includes("IF v_is_authorized IS NOT TRUE THEN"), "fail closed when authorization boolean is NULL")
})

Deno.test("all four financial entry points have an authorization gate", () => {
  const adminChecks = sql.split("public.is_admin_user() IS TRUE").length - 1
  assert(adminChecks === 4, `expected admin gate in wallet, KPIs, base and wrapper; got ${adminChecks}`)
  const serviceChecks = sql.split("COALESCE(auth.role(), '') = 'service_role'").length - 1
  assert(serviceChecks === 4, `expected service_role gate in all four; got ${serviceChecks}`)
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.get_wallet_statement"))
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.get_financial_observability_kpis"))
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.run_financial_reconciliation_base"))
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.run_financial_reconciliation("))
})

Deno.test("least privilege: base helper revoked from authenticated, admin UI APIs retained", () => {
  assert(sql.includes("REVOKE ALL ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) FROM PUBLIC, anon, authenticated;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) TO service_role;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation(uuid, integer) TO authenticated, service_role;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.get_financial_observability_kpis() TO authenticated, service_role;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.get_wallet_statement(uuid, uuid) TO authenticated, service_role;"))
})

Deno.test("defect #2 reconciliation mismatch check is preserved", () => {
  const occurrences = sql.split("CLAWBACK_WITHOUT_PROCESSED_REFUND").length - 1
  assert(occurrences >= 2, `expected mismatch branch in both reconciliation functions; got ${occurrences}`)
})

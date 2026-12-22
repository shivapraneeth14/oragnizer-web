// Regression checks for CHIGZO-M-05 cancelled payout money_out reporting.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/statement_payout_money_out.test.ts

import { assert } from "jsr:@std/assert"

const sql = await Deno.readTextFile(
  new URL("../migrations/202612220013_statement_payout_money_out.sql", import.meta.url),
)

Deno.test("both statement base functions only report money_out for success payouts", () => {
  for (const fn of ["get_admin_financial_statement_base", "get_organizer_financial_statement_base"]) {
    const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}`)
    assert(start >= 0, `${fn} missing`)
    const next = sql.indexOf("CREATE OR REPLACE FUNCTION public.", start + 10)
    const block = sql.slice(start, next > 0 ? next : undefined)
    assert(block.includes("CASE\n        WHEN pi.status = 'success' THEN pi.amount\n        ELSE 0\n      END::INTEGER AS money_out"), `${fn} money_out must be success-only`)
    assert(block.includes("pi.amount AS gross_amount"), `${fn} keeps original amount in gross_amount`)
    assert(block.includes("WHEN pi.status = 'success' THEN pi.amount\n        ELSE 0 END AS wallet_debit_amount"), `${fn} wallet_debit_amount stays success-only`)
    assert(block.includes("WHEN pi.status IN ('pending_confirmation', 'disputed') THEN pi.amount\n        ELSE 0 END AS reserved_amount"), `${fn} reserved_amount stays pending/disputed`)
    assert(block.includes("WHEN rt.transaction_type = 'refund' OR rt.status IN ('success', 'processed') THEN rt.money_out"), `${fn} running balance unchanged`)
  }
})

Deno.test("statement grants preserved", () => {
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.get_admin_financial_statement_base(uuid, uuid) TO authenticated, service_role"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.get_organizer_financial_statement_base(uuid, uuid) TO authenticated, service_role"))
})

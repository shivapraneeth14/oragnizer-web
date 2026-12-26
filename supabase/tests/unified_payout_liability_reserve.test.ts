// Regression checks for CHIGZO-M-08: unified payout availability/refund liability reserve.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/unified_payout_liability_reserve.test.ts

import { assert } from "jsr:@std/assert"

const sql = await Deno.readTextFile(
  new URL("../migrations/202612230014_unified_payout_liability_reserve.sql", import.meta.url),
)
const liveBase = await Deno.readTextFile(
  new URL("../migrations/202612230014_unified_payout_liability_reserve.sql", import.meta.url),
)

function functionBlock(name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`)
  assert(start >= 0, `${name} missing`)
  const next = sql.indexOf("CREATE OR REPLACE FUNCTION public.", start + 20)
  return sql.slice(start, next > 0 ? next : undefined)
}

Deno.test("canonical refund liability breakdown uses immutable ledgers and is internal-only", () => {
  const block = functionBlock("compute_refund_liability_breakdown")
  assert(block.includes("public.payment_refund_history"))
  assert(block.includes("public.refund_clawbacks"))
  assert(block.includes("public.payment_sales"))
  assert(block.includes("'open_refunds'"))
  assert(block.includes("'clawback_pending'"))
  assert(block.includes("'total_liability'"))
  assert(sql.includes("REVOKE ALL ON FUNCTION public.compute_refund_liability_breakdown(uuid, uuid) FROM PUBLIC, anon, authenticated;"))
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.compute_refund_liability_breakdown(uuid, uuid) TO service_role;"))
})

Deno.test("community availability consumes canonical liability breakdown", () => {
  const block = functionBlock("compute_community_payout_availability")
  assert(block.includes("public.compute_refund_liability_breakdown(p_community_id, NULL)"))
  assert(block.includes("(v_liability->>'total_liability')::BIGINT"))
  assert(block.includes("'pending_clawback_liability', v_clawback_remaining"))
  assert(block.includes("'uncommitted_balance', v_uncommitted"))
  assert(block.includes("'open_refund_liability', v_open_refund_liability"))
})

Deno.test("admin refund liability summary uses canonical breakdown, not legacy mutable-payment formula", () => {
  const block = functionBlock("admin_refund_liability_summary")
  assert(block.includes("public.compute_refund_liability_breakdown(p_community_id, p_event_id)"))
  assert(block.includes("IF NOT public.is_admin_user() THEN"))
  assert(!block.includes("refund_amount_due"))
  assert(!block.includes("organizer_share"))
})

Deno.test("payout reconfirmation checks canonical event and community availability", () => {
  const block = functionBlock("admin_request_payout_reconfirmation")
  assert(block.includes("IF v_payout.event_id IS NOT NULL THEN"))
  assert(block.includes("public.compute_event_payout_availability(v_payout.event_id, p_payout_id)"))
  assert(block.includes("public.compute_community_payout_availability(v_payout_community_id, p_payout_id)"))
  assert(block.includes("'pending_clawback_liability', v_clawback_pending"))
  assert(block.includes("IF NOT public.is_admin_user() THEN"))
  assert(!block.includes("GREATEST(0, v_community.wallet_balance - v_locked_payouts)"))
})

Deno.test("observability KPIs use canonical community uncommitted balances and clawback reserve", () => {
  const block = functionBlock("get_financial_observability_kpis")
  assert(block.includes("public.compute_community_payout_availability(c.id, NULL)"))
  assert(block.includes("v_total_pending_clawbacks"))
  assert(block.includes("'total_pending_clawbacks_paise', v_total_pending_clawbacks"))
  assert(block.includes("'total_uncommitted_payable_paise', v_total_uncommitted"))
  assert(!block.includes("'total_uncommitted_payable_paise', GREATEST(0, (v_stored_wallet - v_pending_payouts - v_disputed_payouts))"))
})

Deno.test("financial reconciliation uses canonical availability and preserves base auth lock", () => {
  assert(liveBase.includes("community_availability AS ("))
  assert(liveBase.includes("public.compute_community_payout_availability(tc.id, NULL) AS avail"))
  assert(liveBase.includes("COALESCE((ca.avail->>'uncommitted_balance')::BIGINT, 0)::BIGINT AS uncommitted_wallet_balance"))
  assert(liveBase.includes("'pending_clawback_liability', ec.pending_clawback_liability"))
  assert(liveBase.includes("REVOKE ALL ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) FROM PUBLIC, anon, authenticated;"))
  assert(liveBase.includes("GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) TO service_role;"))
})

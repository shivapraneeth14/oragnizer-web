import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { COMMUNITY_CLOSING_MESSAGE } from "./deletion.ts"

const REFUSALS: Record<string, [number, string]> = {
  community_not_found: [404, "Community not found"],
  not_owner: [403, "Only the community owner can manage payout accounts"],
  account_suspended: [403, "Your account is suspended, so payout accounts cannot be changed. Please contact customer support."],
  community_closing: [409, COMMUNITY_CLOSING_MESSAGE],
  invalid_number: [400, "Bank account number must be between 9 and 18 digits"],
  duplicate_account: [409, "This bank account is already added to this community."],
  account_not_found: [404, "Beneficiary not found"],
  account_active: [400, "Cannot remove active beneficiary. Switch to another account first."],
  account_has_payouts: [409, "This account has received payouts, so it stays on record. It will not be used unless you switch to it."],
}

/** Add, switch or remove a payout account in one database transaction. */
export async function changePayoutAccount(
  supabase: SupabaseClient,
  args: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { data, error } = await supabase.rpc("change_payout_account", args)
  if (error) {
    console.error("change_payout_account failed:", error.message)
    return { status: 500, body: { error: "The change was not saved. Please try again." } }
  }
  if (data?.ok) return { status: 200, body: { success: true, beneficiary_id: data.beneficiary_id } }
  const [status, message] = REFUSALS[data?.error] ?? [400, "The change was not saved. Please try again."]
  return { status, body: { error: message, code: data?.error } }
}

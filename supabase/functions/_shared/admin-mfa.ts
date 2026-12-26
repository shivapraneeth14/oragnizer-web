import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { tokenAal } from "./aal.ts"
import { getCorsHeaders } from "./cors.ts"

/**
 * WAL-17: server functions run with the service role, so the database's own
 * admin MFA check does not see the caller's session. Every admin branch must
 * therefore check the caller's token here. Fails closed when the setting
 * cannot be read.
 */
export async function adminMfaSatisfied(supabase: SupabaseClient, req: Request): Promise<boolean> {
  const header = req.headers.get("Authorization") ?? ""
  if (!header.startsWith("Bearer ")) return false
  if (tokenAal(header.slice(7)) === "aal2") return true
  const { data, error } = await supabase.rpc("is_mfa_enforced")
  return !error && data === false
}

export function adminMfaRequiredResponse(req: Request): Response {
  return new Response(
    JSON.stringify({ error: "Verify with your authenticator app before doing this.", code: "mfa_required" }),
    { status: 403, headers: { "Content-Type": "application/json", ...getCorsHeaders(req) } },
  )
}

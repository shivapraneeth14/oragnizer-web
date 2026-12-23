// Generates one-time recovery codes for the admin. Requires an admin session at
// AAL2 (i.e. TOTP just verified). Returns the plaintext codes ONCE; only hashes are
// stored. Codes are never logged.
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { getCorsHeaders } from "../_shared/cors.ts"
import { tokenAal } from "../_shared/aal.ts"
import { logError } from "../_shared/logger.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

Deno.serve(async (req) => {
  const cors = getCorsHeaders(req)
  const json = (b: unknown, s = 200) =>
    new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...cors } })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)
  try {
    const auth = req.headers.get("Authorization")
    if (!auth?.startsWith("Bearer ")) return json({ error: "Unauthorized." }, 401)
    const token = auth.slice(7)
    const { data: { user }, error } = await supabase.auth.getUser(token)
    if (error || !user) return json({ error: "Invalid session." }, 401)
    const { data: caller } = await supabase.from("profiles").select("is_admin").eq("id", user.id).maybeSingle()
    if (!caller?.is_admin) return json({ error: "Access denied." }, 403)
    if (tokenAal(token) !== "aal2") return json({ error: "MFA verification required." }, 403)

    const { data: codes, error: rpcErr } = await supabase.rpc("generate_admin_recovery_codes", { p_admin: user.id, p_count: 10 })
    if (rpcErr) return json({ error: "Could not generate recovery codes." }, 500)
    await supabase.from("audit_log").insert({ actor_id: user.id, action: "admin_mfa_recovery_codes_generated", target_type: "user", target_id: user.id })
    return json({ codes }) // shown once in the UI; never logged
  } catch (err) {
    logError("admin-mfa-recovery-codes", err)
    return json({ error: "Something went wrong." }, 500)
  }
})

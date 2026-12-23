// Turns mandatory MFA on/off. Requires an admin at AAL2. Enabling is refused unless
// admin_mfa_enforcement_safe() is true (every admin has a verified factor + codes),
// so enforcing can never lock the admin out.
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

    const body = await req.json().catch(() => ({}))
    const enabled = body?.enabled === true
    const { data: result, error: rpcErr } = await supabase.rpc("set_mfa_enforced", { p_enabled: enabled, p_actor: user.id })
    if (rpcErr) return json({ error: rpcErr.message || "Could not update enforcement." }, 400)
    await supabase.from("audit_log").insert({ actor_id: user.id, action: enabled ? "admin_mfa_enforced_on" : "admin_mfa_enforced_off", target_type: "config", target_id: null })
    return json({ ok: true, mfa_enforced: result })
  } catch (err) {
    logError("admin-mfa-enforce", err)
    return json({ error: "Something went wrong." }, 500)
  }
})

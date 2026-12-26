// Account recovery when the authenticator is lost. The admin signs in with their
// password (AAL1), then submits a recovery code here. We consume the code (single
// use) and remove their TOTP factors so they can re-enroll. Codes are never logged.
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { getCorsHeaders } from "../_shared/cors.ts"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { logError } from "../_shared/logger.ts"

const url = requiredEnv("SUPABASE_URL")
const serviceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(url, serviceKey)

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

    const rl = await checkRateLimit(user.id, "admin-mfa-recover")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => ({}))
    const code = typeof body?.recovery_code === "string" ? body.recovery_code : ""
    if (!code) return json({ error: "Recovery code required." }, 400)

    const { data: ok } = await supabase.rpc("consume_admin_recovery_code", { p_admin: user.id, p_code: code })
    if (ok !== true) return json({ error: "Invalid or already-used recovery code." }, 400)

    // Remove every TOTP factor so the admin can re-enroll a new authenticator.
    const adminHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
    const uRes = await fetch(`${url}/auth/v1/admin/users/${user.id}`, { headers: adminHeaders })
    const uJson = await uRes.json().catch(() => ({})) as { factors?: { id: string; factor_type?: string }[] }
    const list = (uJson.factors ?? []).filter((f) => f.factor_type === "totp")
    for (const f of list) {
      await fetch(`${url}/auth/v1/admin/users/${user.id}/factors/${f.id}`, { method: "DELETE", headers: adminHeaders })
    }
    await supabase.from("audit_log").insert({ actor_id: user.id, action: "admin_mfa_recovered", target_type: "user", target_id: user.id })
    return json({ ok: true, reenroll_required: true })
  } catch (err) {
    logError("admin-mfa-recover", err)
    return json({ error: "Something went wrong." }, 500)
  }
})

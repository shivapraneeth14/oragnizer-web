import { json, service } from "../_shared/http.ts"
import { safeEqual } from "../_shared/crypto.ts"
import { optionalEnv } from "../_shared/env.ts"
import { logError } from "../_shared/logger.ts"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"

// Creates the first administrator of an empty project. It never changes an
// existing account's password and refuses once any administrator exists.
Deno.serve(async (req) => {
  if (req.method !== "POST") return json(req, 405, { error: "Method not allowed" })
  const rl = await checkRateLimit(getClientIp(req), "seed-admin")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)
  try {
    const secret = optionalEnv("SEED_ADMIN_SECRET")
    if (!secret || !safeEqual(req.headers.get("x-seed-admin-secret") ?? "", secret)) return json(req, 403, { error: "Not authorized." })

    const { count, error: adminError } = await service.from("profiles").select("id", { count: "exact", head: true }).eq("is_admin", true)
    if (adminError) throw adminError
    if (count) return json(req, 409, { error: "An administrator already exists." })

    const email = optionalEnv("ADMIN_EMAIL")
    const password = optionalEnv("ADMIN_PASSWORD")
    if (!email || !password) return json(req, 500, { error: "Admin credentials not configured." })
    if (password.length < 12) return json(req, 500, { error: "The admin password must be at least 12 characters." })
    const { data: existing, error: lookupError } = await service.rpc("get_user_id_by_email", { p_email: email })
    if (lookupError) throw lookupError
    if (existing) return json(req, 409, { error: "An account with the administrator's address already exists." })

    const { data, error } = await service.auth.admin.createUser({
      email, password, email_confirm: true,
      app_metadata: { cluvo_provisioned: true },
      user_metadata: { first_name: "Admin", last_name: "User" },
    })
    if (error || !data.user) throw error ?? new Error("no user returned")
    const { data: updated, error: updateError } = await service.from("profiles").update({ is_admin: true }).eq("id", data.user.id).select("id")
    if (updateError || !updated?.length) throw updateError ?? new Error("profile was not created")
    return json(req, 200, { success: true })
  } catch (err) {
    logError("seed-admin", err)
    return json(req, 500, { error: "Something went wrong." })
  }
})

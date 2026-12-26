import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { NOT_ORGANIZER_MESSAGE, SUSPENDED_MESSAGE } from "../_shared/organizer.ts"
import { resolveAccessRelations } from "../_shared/authz.ts"
import { DELETION_PENDING_MESSAGE } from "../_shared/deletion.ts"
import { logError } from "../_shared/logger.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabaseAnonKey = requiredEnv("SUPABASE_ANON_KEY")
const anonClient = createClient(supabaseUrl, supabaseAnonKey)
const supabase = createClient(supabaseUrl, supabaseServiceKey)


const jsonResponseBase = (body: Record<string, unknown>, status = 200, corsHeaders: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  const jsonResponse = (body: Record<string, unknown>, status = 200) => jsonResponseBase(body, status, corsHeaders)
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  const ip = getClientIp(req)
  const rl = await checkRateLimit(ip, "check-organizer")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  try {
    const authHeader = req.headers.get("Authorization") ?? ""
    const token = authHeader.replace(/^Bearer\s+/i, "").trim()
    if (!token) {
      return jsonResponse({ error: "Missing session token." }, 401)
    }

    const { data, error } = await anonClient.auth.getUser(token)
    if (authUnavailable(error)) return jsonResponse({ error: AUTH_UNAVAILABLE_MESSAGE }, 503)
    if (error || !data.user) {
      return jsonResponse({ error: "Invalid or expired session." }, 401)
    }

    const user = data.user

    const { data: callerProfile } = await supabase
      .from("profiles")
      .select("deleted_at, deletion_grace_started_at, is_admin")
      .eq("id", user.id)
      .maybeSingle()
    if (callerProfile?.deleted_at) {
      return jsonResponse({ organizer: false, message: SUSPENDED_MESSAGE }, 403)
    }
    if (callerProfile?.deletion_grace_started_at) {
      return jsonResponse({
        organizer: false,
        message: DELETION_PENDING_MESSAGE,
        deletion_grace: true,
      }, 403)
    }

    const { relations, error: accessError } = await resolveAccessRelations(supabase, user)
    if (accessError) {
      logError("check-organizer resolve:", accessError)
      return jsonResponse({ error: "Something went wrong. Try again." }, 500)
    }

    const isAdmin = callerProfile?.is_admin === true
    if (relations.length === 0 && !isAdmin) {
      return jsonResponse({ organizer: false, relations: [], message: NOT_ORGANIZER_MESSAGE })
    }

    return jsonResponse({ organizer: true, relations, is_admin: isAdmin })
  } catch (err) {
    logError("check-organizer", err)
    return jsonResponse({ error: "Something went wrong. Try again." }, 500)
  }
})

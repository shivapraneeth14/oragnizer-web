import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess } from "../_shared/access-utils.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "access-lookup")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as { community_id?: unknown; email?: unknown } | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    if (!communityId) return json(req, { error: "community_id is required." }, 400)
    if (!EMAIL_RE.test(email)) return json(req, { error: "Please enter a valid email address." }, 400)

    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can manage access." }, 403)
    }

    const { data: community } = await supabase
      .from("communities")
      .select("owner_id")
      .eq("id", communityId)
      .is("deleted_at", null)
      .maybeSingle()
    if (!community) return json(req, { error: "Community not found." }, 404)

    const { data: userId, error: lookupError } = await supabase.rpc("get_user_id_by_email", { p_email: email })
    if (lookupError) {
      logError("access-lookup rpc", lookupError)
      return json(req, { error: "Could not check that email right now. Try again." }, 500)
    }

    if (!userId) {
      return json(req, { found: false, is_owner: false })
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("id, first_name, last_name, username, avatar_url, deleted_at, suspended_at")
      .eq("id", userId)
      .maybeSingle()

    if (!profile || profile.deleted_at || profile.suspended_at) {
      return json(req, { found: false, is_owner: false })
    }

    return json(req, {
      found: true,
      is_owner: profile.id === community.owner_id,
      user: {
        id: profile.id,
        first_name: profile.first_name,
        last_name: profile.last_name,
        username: profile.username,
        avatar_url: profile.avatar_url,
      },
    })
  } catch (err) {
    logError("access-lookup", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

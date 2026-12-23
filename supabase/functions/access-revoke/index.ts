import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess, broadcastAccessChanged } from "../_shared/access-utils.ts"
import { logOrganizerActivity } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "access-revoke")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as { community_id?: unknown; grant_id?: unknown } | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    const grantId = typeof body?.grant_id === "string" ? body.grant_id : ""
    if (!communityId || !grantId) return json(req, { error: "community_id and grant_id are required." }, 400)
    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can manage access." }, 403)
    }

    const { data: existing } = await supabase
      .from("organizer_access_grants")
      .select("*")
      .eq("id", grantId)
      .eq("community_id", communityId)
      .maybeSingle()
    if (!existing) return json(req, { error: "Access grant not found." }, 404)

    if (!existing.revoked_at) {
      const { error: revokeError } = await supabase
        .from("organizer_access_grants")
        .update({ revoked_at: new Date().toISOString(), revoked_by: user.id, updated_at: new Date().toISOString() })
        .eq("id", grantId)
        .eq("community_id", communityId)
      if (revokeError) {
        logError("access-revoke", revokeError)
        return json(req, { error: "Could not revoke access. Try again." }, 500)
      }
      await logOrganizerActivity(supabase, {
        communityId,
        actorId: user.id,
        action: "access.revoked",
        targetType: "access_grant",
        targetId: grantId,
        summary: `Revoked access for ${existing.email}`,
        details: { permissions: existing.permissions, event_id: existing.event_id },
      })
      if (existing.user_id) await broadcastAccessChanged([existing.user_id])
    }

    return json(req, { success: true })
  } catch (err) {
    logError("access-revoke", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

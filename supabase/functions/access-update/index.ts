import { COMMUNITY_CLOSING_MESSAGE, isCommunityInClosureGrace } from "../_shared/deletion.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess, broadcastAccessChanged } from "../_shared/access-utils.ts"
import { logOrganizerActivity, sanitizePermissions, EVENT_SCOPED_PERMISSIONS } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "access-update")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    const grantId = typeof body?.grant_id === "string" ? body.grant_id : ""
    if (!communityId || !grantId) return json(req, { error: "community_id and grant_id are required." }, 400)
    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can manage access." }, 403)
    }

    if (await isCommunityInClosureGrace(supabase, communityId)) return json(req, { error: COMMUNITY_CLOSING_MESSAGE }, 409)

    const { data: existing } = await supabase
      .from("organizer_access_grants")
      .select("*")
      .eq("id", grantId)
      .eq("community_id", communityId)
      .maybeSingle()
    if (!existing) return json(req, { error: "Access grant not found." }, 404)
    if (existing.revoked_at) return json(req, { error: "Revoked access cannot be edited. Add a new grant instead." }, 409)

    const scope = body?.scope === "event" ? "event" : body?.scope === "community" ? "community" : ""
    const eventId = scope === "event" && typeof body?.event_id === "string" && body.event_id ? body.event_id : null
    const permissions = sanitizePermissions(body?.permissions)
    if (!scope) return json(req, { error: "Choose whether access is for the whole community or one event." }, 400)
    if (scope === "event" && !eventId) return json(req, { error: "Select an event for event-scoped access." }, 400)
    if (permissions.length === 0) return json(req, { error: "Select at least one permission." }, 400)
    if (scope === "event") {
      const invalid = permissions.filter((p) => !EVENT_SCOPED_PERMISSIONS.has(p))
      if (invalid.length > 0) return json(req, { error: "Some selected permissions are only available for whole-community access." }, 400)
      const { data: event } = await supabase
        .from("events")
        .select("id, community_id, end_date, start_date, deleted_at")
        .eq("id", eventId)
        .maybeSingle()
      if (!event || event.deleted_at || event.community_id !== communityId) {
        return json(req, { error: "Event not found in this community." }, 400)
      }
    }

    let expiresAt: string | null = existing.expires_at ?? null
    if (body?.expires_at === null || body?.expires_at === "") {
      expiresAt = null
    } else if (typeof body?.expires_at === "string" && body.expires_at.trim()) {
      const parsed = new Date(body.expires_at)
      if (Number.isNaN(parsed.getTime())) return json(req, { error: "Expiry date is invalid." }, 400)
      if (parsed.getTime() <= Date.now()) return json(req, { error: "Expiry date must be in the future." }, 400)
      expiresAt = parsed.toISOString()
    }

    const { data: updated, error: updateError } = await supabase
      .from("organizer_access_grants")
      .update({
        event_id: eventId,
        permissions,
        expires_at: expiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq("id", grantId)
      .eq("community_id", communityId)
      .select("*")
      .single()
    if (updateError || !updated) {
      logError("access-update", updateError)
      if ((updateError as { code?: string } | null)?.code === "23505") {
        return json(req, { error: "This person already has active access for that event/scope." }, 409)
      }
      return json(req, { error: "Could not update access. Try again." }, 500)
    }

    await logOrganizerActivity(supabase, {
      communityId,
      actorId: user.id,
      action: "access.updated",
      targetType: "access_grant",
      targetId: grantId,
      summary: `Updated access for ${existing.email}`,
      details: {
        before: { scope: existing.event_id ? "event" : "community", event_id: existing.event_id, permissions: existing.permissions },
        after: { scope, event_id: eventId, permissions },
      },
    })
    if (existing.user_id) await broadcastAccessChanged([existing.user_id])

    return json(req, { grant: updated })
  } catch (err) {
    logError("access-update", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

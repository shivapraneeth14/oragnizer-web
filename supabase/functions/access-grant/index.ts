import { COMMUNITY_CLOSING_MESSAGE, isCommunityInClosureGrace } from "../_shared/deletion.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess, broadcastAccessChanged } from "../_shared/access-utils.ts"
import {
  EVENT_SCOPED_PERMISSIONS,
  logOrganizerActivity,
  notifyUser,
  sanitizePermissions,
} from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function validateGrantInput(
  supabase: SupabaseClient,
  body: Record<string, unknown>,
  communityId: string,
  excludeGrantId?: string,
) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : ""
  const scope = body.scope === "event" ? "event" : body.scope === "community" ? "community" : ""
  const eventId = scope === "event" && typeof body.event_id === "string" && body.event_id ? body.event_id : null
  const permissions = sanitizePermissions(body.permissions)

  if (!EMAIL_RE.test(email)) return { error: "Please enter a valid email address." }
  if (!scope) return { error: "Choose whether access is for the whole community or one event." }
  if (scope === "event" && !eventId) return { error: "Select an event for event-scoped access." }
  if (permissions.length === 0) return { error: "Select at least one permission." }
  if (scope === "event") {
    const invalid = permissions.filter((p) => !EVENT_SCOPED_PERMISSIONS.has(p))
    if (invalid.length > 0) {
      return { error: "Some selected permissions are only available for whole-community access." }
    }
  }

  let expiresAt: string | null = null
  let eventEnd: string | null = null
  if (scope === "event" && eventId) {
    const { data, error } = await supabase
      .from("events")
      .select("id, community_id, end_date, start_date, deleted_at")
      .eq("id", eventId)
      .maybeSingle()
    if (error) return { error: "We could not check this event. Please try again." }
    const event = data as { community_id: string; end_date: string | null; start_date: string | null; deleted_at: string | null } | null
    if (!event || event.deleted_at || event.community_id !== communityId) {
      return { error: "Event not found in this community." }
    }
    eventEnd = (event.end_date ?? event.start_date ?? null) as string | null
  }

  if (typeof body.expires_at === "string" && body.expires_at.trim()) {
    const parsed = new Date(body.expires_at)
    if (Number.isNaN(parsed.getTime())) return { error: "Expiry date is invalid." }
    if (parsed.getTime() <= Date.now()) return { error: "Expiry date must be in the future." }
    expiresAt = parsed.toISOString()
  } else if (scope === "event" && body.auto_expire !== false) {
    expiresAt = eventEnd
  }

  const { data: targetId, error: lookupError } = await supabase.rpc("get_user_id_by_email", { p_email: email })
  if (lookupError) return { error: "Could not check that email right now. Try again." }
  const userId = (targetId as string | null) ?? null

  {
    const q = supabase
      .from("organizer_access_grants")
      .select("id")
      .eq("community_id", communityId)
      .eq("email", email)
      .is("revoked_at", null)
      .neq("id", excludeGrantId ?? "00000000-0000-0000-0000-000000000000")
    const { data: existing } = eventId
      ? await q.eq("event_id", eventId).maybeSingle()
      : await q.is("event_id", null).maybeSingle()
    if (existing) return { error: "This email already has active access for this scope." }
  }

  return { email, scope, eventId, permissions, expiresAt, userId }
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "access-grant")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    if (!communityId) return json(req, { error: "community_id is required." }, 400)
    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can manage access." }, 403)
    }

    const { data: community } = await supabase
      .from("communities")
      .select("owner_id, name")
      .eq("id", communityId)
      .is("deleted_at", null)
      .maybeSingle()
    if (!community) return json(req, { error: "Community not found." }, 404)

    if (await isCommunityInClosureGrace(supabase, communityId)) return json(req, { error: COMMUNITY_CLOSING_MESSAGE }, 409)

    const emailInput = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
    if (emailInput && emailInput === (user.email ?? "").trim().toLowerCase()) {
      return json(req, { error: "You already manage this community." }, 400)
    }

    const validated = await validateGrantInput(supabase, body ?? {}, communityId)
    if ("error" in validated) return json(req, { error: validated.error }, 400)

    const { data: targetProfile } = validated.userId
      ? await supabase.from("profiles").select("id, deleted_at, suspended_at").eq("id", validated.userId).maybeSingle()
      : { data: null }
    if (targetProfile && targetProfile.id === community.owner_id) {
      return json(req, { error: "The community owner already has full access." }, 400)
    }
    if (targetProfile && (targetProfile.deleted_at || targetProfile.suspended_at)) {
      return json(req, { error: "That account is suspended." }, 400)
    }

    const { data: grant, error: insertError } = await supabase
      .from("organizer_access_grants")
      .insert({
        community_id: communityId,
        event_id: validated.eventId,
        email: validated.email,
        user_id: validated.userId,
        permissions: validated.permissions,
        granted_by: user.id,
        expires_at: validated.expiresAt,
        activated_at: validated.userId ? new Date().toISOString() : null,
      })
      .select("*")
      .single()
    if (insertError || !grant) {
      logError("access-grant insert", insertError)
      if ((insertError as { code?: string } | null)?.code === "23505") {
        return json(req, { error: "This email already has active access for this scope." }, 409)
      }
      return json(req, { error: "Could not save access. Try again." }, 500)
    }

    await logOrganizerActivity(supabase, {
      communityId,
      actorId: user.id,
      action: "access.granted",
      targetType: "access_grant",
      targetId: grant.id,
      summary: `Added access for ${validated.email}`,
      details: {
        scope: validated.scope,
        event_id: validated.eventId,
        permissions: validated.permissions,
        pending: !validated.userId,
        expires_at: validated.expiresAt,
      },
    })
    if (validated.userId) {
      await notifyUser(supabase, {
        userId: validated.userId,
        type: "organizer_access_granted",
        title: "You've been given organizer access",
        body: `You now have access to help manage "${community.name}". Sign in to the organizer portal to view your permissions.`,
      })
      await broadcastAccessChanged([validated.userId])
    }

    return json(req, { grant })
  } catch (err) {
    logError("access-grant", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess } from "../_shared/access-utils.ts"
import type { AccessGrantRow } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

function displayStatus(grant: AccessGrantRow): "revoked" | "expired" | "pending" | "active" {
  if (grant.revoked_at) return "revoked"
  if (grant.expires_at && new Date(grant.expires_at).getTime() <= Date.now()) return "expired"
  if (!grant.user_id) return "pending"
  return "active"
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "access-list")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as { community_id?: unknown } | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    if (!communityId) return json(req, { error: "community_id is required." }, 400)

    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can view access." }, 403)
    }

    const { data: community, error: communityError } = await supabase
      .from("communities")
      .select("id, name, owner_id")
      .eq("id", communityId)
      .is("deleted_at", null)
      .maybeSingle()
    if (communityError || !community) return json(req, { error: "Community not found." }, 404)

    const { data: grantsRaw, error: grantsError } = await supabase
      .from("organizer_access_grants")
      .select("*")
      .eq("community_id", communityId)
      .order("created_at", { ascending: false })
      .limit(200)
    if (grantsError) {
      logError("access-list grants", grantsError)
      return json(req, { error: "Could not load access list. Try again." }, 500)
    }

    const grants = (grantsRaw ?? []) as AccessGrantRow[]
    const userIds = Array.from(new Set(grants.map((g) => g.user_id).filter((id): id is string => Boolean(id))))

    let profilesById = new Map<string, { id: string; first_name: string | null; last_name: string | null; username: string | null; avatar_url: string | null }>()
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from("profiles")
        .select("id, first_name, last_name, username, avatar_url")
        .in("id", userIds)
      profilesById = new Map((profiles ?? []).map((p) => [p.id as string, p as { id: string; first_name: string | null; last_name: string | null; username: string | null; avatar_url: string | null }]))
    }

    let lastActiveByUser = new Map<string, string>()
    if (userIds.length > 0) {
      const { data: activity } = await supabase
        .from("organizer_activity")
        .select("actor_id, created_at")
        .eq("community_id", communityId)
        .in("actor_id", userIds)
        .order("created_at", { ascending: false })
        .limit(1000)
      for (const row of activity ?? []) {
        const actor = row.actor_id as string | null
        if (actor && !lastActiveByUser.has(actor)) lastActiveByUser.set(actor, row.created_at as string)
      }
    }

    return json(req, {
      owner_id: community.owner_id,
      grants: grants.map((g) => ({
        ...g,
        status: displayStatus(g),
        profile: g.user_id ? profilesById.get(g.user_id) ?? null : null,
        last_active_at: g.user_id ? lastActiveByUser.get(g.user_id) ?? null : null,
      })),
    })
  } catch (err) {
    logError("access-list", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

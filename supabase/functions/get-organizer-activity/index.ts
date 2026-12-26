import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json, canManageAccess } from "../_shared/access-utils.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const GROUPS: Record<string, string[]> = {
  access: ["access.granted", "access.updated", "access.revoked", "access.activated", "access.expired"],
  check_in: ["check_in.scanned"],
  events: ["event.created", "event.updated", "event.cancelled", "event.deleted"],
  members: ["member.removed"],
  media: ["media.uploaded", "media.deleted"],
  finance: ["refund.issued", "payout.confirmed", "payout.disputed", "payout.cancelled"],
  settings: ["community.updated"],
  moderation: ["discussion.message_removed", "discussion.user_restricted", "discussion.user_unrestricted"],
  coupons: ["coupon.created", "coupon.updated", "coupon.paused", "coupon.resumed", "coupon.archived"],
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "get-organizer-activity")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    if (!communityId) return json(req, { error: "community_id is required." }, 400)
    if (!(await canManageAccess(supabase, user.id, communityId, req))) {
      return json(req, { error: "Only the community owner can view activity." }, 403)
    }

    const limitRaw = typeof body?.limit === "number" ? body.limit : 50
    const limit = Math.min(Math.max(Math.trunc(limitRaw), 1), 100)
    const offsetRaw = typeof body?.offset === "number" ? body.offset : 0
    const offset = Math.max(Math.trunc(offsetRaw), 0)

    let query = supabase
      .from("organizer_activity")
      .select("*", { count: "exact" })
      .eq("community_id", communityId)
      .order("created_at", { ascending: false })

    if (typeof body?.actor_id === "string" && UUID_RE.test(body.actor_id)) {
      query = query.eq("actor_id", body.actor_id)
    }
    if (typeof body?.group === "string" && GROUPS[body.group]) {
      query = query.in("action", GROUPS[body.group])
    }
    if (typeof body?.from === "string" && body.from) {
      const from = new Date(body.from)
      if (Number.isNaN(from.getTime())) return json(req, { error: "Invalid start date." }, 400)
      query = query.gte("created_at", from.toISOString())
    }
    if (typeof body?.to === "string" && body.to) {
      const to = new Date(body.to)
      if (Number.isNaN(to.getTime())) return json(req, { error: "Invalid end date." }, 400)
      query = query.lte("created_at", to.toISOString())
    }

    const { data: rows, error, count } = await query.range(offset, offset + limit - 1)
    if (error) {
      logError("get-organizer-activity", error)
      return json(req, { error: "Could not load activity. Try again." }, 500)
    }

    const actorIds = Array.from(new Set((rows ?? []).map((r) => r.actor_id as string | null).filter((id): id is string => Boolean(id))))
    const profiles = new Map<string, { id: string; first_name: string | null; last_name: string | null; username: string | null; avatar_url: string | null }>()
    if (actorIds.length > 0) {
      const { data: profileRows } = await supabase
        .from("profiles")
        .select("id, first_name, last_name, username, avatar_url")
        .in("id", actorIds)
      for (const p of profileRows ?? []) profiles.set(p.id as string, p as { id: string; first_name: string | null; last_name: string | null; username: string | null; avatar_url: string | null })
    }

    return json(req, {
      items: (rows ?? []).map((r) => ({
        ...r,
        actor: r.actor_id ? profiles.get(r.actor_id as string) ?? null : null,
      })),
      count: count ?? (rows ?? []).length,
    })
  } catch (err) {
    logError("get-organizer-activity", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

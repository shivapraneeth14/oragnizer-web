import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

const TEAM_ROLES = ["OWNER", "ORGANIZER", "MODERATOR"]
const CHUNK = 200

const MEMBER_VISIBILITY_PERMS = new Set([
  "members.view",
  "members.manage",
  "events.view",
  "check_in.view",
  "refunds.manage",
  "payout.view",
])
const REGISTRATION_VISIBILITY_PERMS = new Set([
  "check_in.scan",
  "check_in.view",
  "events.view",
  "refunds.manage",
  "payout.view",
])

async function inChunks<T>(
  ids: string[],
  fn: (batch: string[]) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    out.push(...(await fn(ids.slice(i, i + CHUNK))))
  }
  return out
}

// Returns the contact directory (email included) scoped to what the caller can
// manage: owners/legacy team get their communities as before; delegated grants
// only get contacts for the scope + permissions they actually have.
Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return json({ error: "Unauthorized." }, 401)
    }

    const token = authHeader.slice(7)
    const { data: { user }, error: userError } = await supabase.auth.getUser(token)
    if (userError || !user) return json({ error: "Invalid session." }, 401)

    const rl = await checkRateLimit(user.id, "organizer-contacts")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter)

    const { data: caller } = await supabase
      .from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle()
    const isAdmin = caller?.is_admin === true

    const userIds = new Set<string>([user.id])

    if (isAdmin) {
      const { data: all } = await supabase.from("communities").select("id")
      const allIds = (all ?? []).map((c) => c.id as string)
      const memberRows = await inChunks(allIds, async (batch) => {
        const { data } = await supabase.from("community_members").select("user_id").in("community_id", batch)
        return data ?? []
      })
      const regRows = await inChunks(allIds, async (batch) => {
        const { data } = await supabase
          .from("registrations")
          .select("user_id, events!inner(community_id)")
          .in("events.community_id", batch)
          .is("deleted_at", null)
        return data ?? []
      })
      for (const r of memberRows) userIds.add(r.user_id as string)
      for (const r of regRows) userIds.add(r.user_id as string)
    } else {
      const [{ data: owned }, { data: team }, { data: grantsRaw }] = await Promise.all([
        supabase.from("communities").select("id").eq("owner_id", user.id).is("deleted_at", null),
        supabase.from("community_members").select("community_id").eq("user_id", user.id).in("role", TEAM_ROLES),
        supabase
          .from("organizer_access_grants")
          .select("community_id, event_id, permissions, expires_at")
          .eq("user_id", user.id)
          .is("revoked_at", null),
      ])

      // Full-access communities (owner or legacy team) keep the old behaviour.
      const fullCommunityIds = Array.from(new Set([
        ...(owned ?? []).map((c) => c.id as string),
        ...(team ?? []).map((m) => m.community_id as string),
      ]))

      const fullMemberRows = await inChunks(fullCommunityIds, async (batch) => {
        const { data } = await supabase.from("community_members").select("user_id").in("community_id", batch)
        return data ?? []
      })
      const fullRegRows = await inChunks(fullCommunityIds, async (batch) => {
        const { data } = await supabase
          .from("registrations")
          .select("user_id, events!inner(community_id)")
          .in("events.community_id", batch)
          .is("deleted_at", null)
        return data ?? []
      })
      for (const r of fullMemberRows) userIds.add(r.user_id as string)
      for (const r of fullRegRows) userIds.add(r.user_id as string)

      // Grant-scoped contacts.
      const now = Date.now()
      const grants = ((grantsRaw ?? []) as Array<{ community_id: string; event_id: string | null; permissions: string[]; expires_at: string | null }>)
        .filter((g) => !g.expires_at || new Date(g.expires_at).getTime() > now)
      const communityVisible = new Set<string>()
      const communityEventVisible = new Set<string>()
      const eventVisible = new Set<string>()
      for (const g of grants) {
        const perms = g.permissions ?? []
        const canSeeMembers = perms.some((p) => MEMBER_VISIBILITY_PERMS.has(p))
        const canSeeRegs = perms.some((p) => REGISTRATION_VISIBILITY_PERMS.has(p))
        if (g.event_id) {
          if (canSeeRegs) eventVisible.add(g.event_id)
        } else {
          if (canSeeMembers) communityVisible.add(g.community_id)
          if (canSeeRegs) communityEventVisible.add(g.community_id)
        }
      }

      for (const cid of Array.from(communityVisible)) {
        const { data } = await supabase.from("community_members").select("user_id").eq("community_id", cid)
        for (const r of data ?? []) userIds.add(r.user_id as string)
      }
      if (communityEventVisible.size > 0) {
        const { data } = await supabase
          .from("registrations")
          .select("user_id, events!inner(community_id)")
          .in("events.community_id", Array.from(communityEventVisible))
          .is("deleted_at", null)
        for (const r of data ?? []) userIds.add(r.user_id as string)
      }
      if (eventVisible.size > 0) {
        const { data } = await supabase
          .from("registrations")
          .select("user_id")
          .in("event_id", Array.from(eventVisible))
          .is("deleted_at", null)
        for (const r of data ?? []) userIds.add(r.user_id as string)
      }
    }

    const ids = Array.from(userIds)
    const profileRows = await inChunks(ids, async (batch) => {
      const { data } = await supabase
        .from("profiles")
        .select("id, email, first_name, last_name, username, avatar_url")
        .in("id", batch)
        .is("deleted_at", null)
      return data ?? []
    })

    return json({ contacts: profileRows })
  } catch {
    return json({ error: "Something went wrong." }, 500)
  }
})

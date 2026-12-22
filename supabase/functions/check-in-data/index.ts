import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json } from "../_shared/access-utils.ts"
import { userHasEventPermission } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

type EventRow = {
  id: string
  title: string
  start_date: string
  end_date: string | null
  status: string | null
  community_id: string
}

function isCheckInEligible(event: EventRow, now = new Date()): boolean {
  if (event.status === "cancelled" || event.status === "cancelling") return true
  if (event.status === "completed") return false
  const cutoff = event.end_date || event.start_date
  if (!cutoff) return true
  const ms = new Date(cutoff).getTime()
  return Number.isNaN(ms) ? true : now.getTime() <= ms
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "check-in-data")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const communityId = typeof body?.community_id === "string" ? body.community_id : ""
    const action = typeof body?.action === "string" ? body.action : "events"
    const requestedEventId = typeof body?.event_id === "string" && body.event_id ? body.event_id : null
    if (!communityId) return json(req, { error: "community_id is required." }, 400)

    const { data: community } = await supabase
      .from("communities")
      .select("id")
      .eq("id", communityId)
      .is("deleted_at", null)
      .maybeSingle()
    if (!community) return json(req, { error: "Community not found." }, 404)

    const { data: eventsRaw } = await supabase
      .from("events")
      .select("id, title, start_date, end_date, status, community_id")
      .eq("community_id", communityId)
      .is("deleted_at", null)
      .order("start_date", { ascending: false })

    const events = (eventsRaw ?? []) as EventRow[]
    if (requestedEventId && !events.some((e) => e.id === requestedEventId)) {
      return json(req, { error: "Event not found in this community." }, 404)
    }

    const eligibleEvents = events.filter((e) => isCheckInEligible(e))

    const permissionCache = new Map<string, { canScan: boolean; canView: boolean; canCheckIn: boolean }>()
    await Promise.all(
      eligibleEvents.map(async (event) => {
        const [canScan, canView, canManageCheckIn] = await Promise.all([
          userHasEventPermission(supabase, user.id, event.id, "check_in.scan"),
          userHasEventPermission(supabase, user.id, event.id, "check_in.view"),
          userHasEventPermission(supabase, user.id, event.id, "events.cancel"),
        ])
        permissionCache.set(event.id, { canScan, canView, canCheckIn: canScan || canView || canManageCheckIn })
      }),
    )

    if (action === "events") {
      const allowed = eligibleEvents.filter((e) => permissionCache.get(e.id)?.canCheckIn)
      const counts = new Map<string, { total: number; checked_in: number }>()
      if (allowed.length > 0) {
        const { data: regs } = await supabase
          .from("registrations")
          .select("event_id, checked_in, status")
          .in("event_id", allowed.map((e) => e.id))
          .is("deleted_at", null)
          .in("status", ["confirmed", "attended"])
        for (const r of regs ?? []) {
          const entry = counts.get(r.event_id as string) ?? { total: 0, checked_in: 0 }
          entry.total += 1
          if (r.checked_in) entry.checked_in += 1
          counts.set(r.event_id as string, entry)
        }
      }
      return json(req, {
        events: allowed.map((e) => ({
          id: e.id,
          title: e.title,
          start_date: e.start_date,
          total: counts.get(e.id)?.total ?? 0,
          checked_in: counts.get(e.id)?.checked_in ?? 0,
          can_scan: permissionCache.get(e.id)?.canScan ?? false,
          can_view: permissionCache.get(e.id)?.canView ?? false,
        })),
      })
    }

    if (action === "records") {
      const allowed = eligibleEvents.filter((e) => {
        const perms = permissionCache.get(e.id)
        return perms?.canView && (!requestedEventId || e.id === requestedEventId)
      })
      if (requestedEventId && allowed.length === 0) {
        return json(req, { error: "You don't have permission to view check-in records for this event." }, 403)
      }
      if (allowed.length === 0) return json(req, { records: [] })

      const { data: regs, error } = await supabase
        .from("registrations")
        .select("id, status, checked_in, checked_in_at, user_id, event_id, profiles(first_name, last_name, username), events!inner(title, status, start_date, end_date)")
        .in("event_id", allowed.map((e) => e.id))
        .is("deleted_at", null)
        .in("status", ["confirmed", "attended"])
        .order("checked_in_at", { ascending: false, nullsFirst: false })
        .order("registered_at", { ascending: false })
      if (error) {
        logError("check-in-data records", error)
        return json(req, { error: "Could not load check-in records. Try again." }, 500)
      }
      const records = (regs ?? []).map((r) => {
        const profile = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles
        const event = Array.isArray(r.events) ? r.events[0] : r.events
        const name = `${profile?.first_name ?? ""} ${profile?.last_name ?? ""}`.trim() || profile?.username || "Unknown"
        return {
          id: r.id,
          attendee_name: name,
          event_title: event?.title ?? "",
          checked_in_at: r.checked_in_at ?? "",
          status: r.status,
          event_id: r.event_id,
        }
      })
      return json(req, { records })
    }

    if (action === "lookup") {
      const queryText = typeof body?.query === "string" ? body.query.trim().toLowerCase() : ""
      if (!queryText) return json(req, { error: "Enter a name, email, or booking ID to search." }, 400)

      const allowed = eligibleEvents.filter((e) => {
        const perms = permissionCache.get(e.id)
        return perms?.canScan && (!requestedEventId || e.id === requestedEventId)
      })
      if (requestedEventId && allowed.length === 0) {
        return json(req, { error: "You don't have permission to look up tickets for this event." }, 403)
      }
      if (allowed.length === 0) return json(req, { results: [] })

      const { data: regs, error } = await supabase
        .from("registrations")
        .select("id, user_id, status, qr_code, profiles(first_name, last_name, username, email), events!inner(community_id, status, start_date, end_date, title)")
        .in("event_id", allowed.map((e) => e.id))
        .is("deleted_at", null)
        .in("status", ["confirmed", "attended"])
        .limit(300)
      if (error) {
        logError("check-in-data lookup", error)
        return json(req, { error: "Could not search registrations. Try again." }, 500)
      }

      const results = (regs ?? [])
        .map((r) => {
          const profile = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles
          const event = Array.isArray(r.events) ? r.events[0] : r.events
          return {
            id: r.id as string,
            user_id: r.user_id as string,
            status: r.status as string,
            qr_code: r.qr_code as string | null,
            profiles: profile
              ? {
                  first_name: profile.first_name,
                  last_name: profile.last_name,
                  username: profile.username,
                  email: profile.email,
                }
              : null,
            events: event
              ? {
                  community_id: event.community_id,
                  status: event.status,
                  start_date: event.start_date,
                  end_date: event.end_date,
                  title: event.title,
                }
              : null,
          }
        })
        .filter((r) => {
          if (!r.events) return false
          const fullName = `${r.profiles?.first_name ?? ""} ${r.profiles?.last_name ?? ""}`.trim().toLowerCase()
          const username = (r.profiles?.username ?? "").toLowerCase()
          const email = (r.profiles?.email ?? "").toLowerCase()
          const id = r.id.toLowerCase()
          return fullName.includes(queryText) || username.includes(queryText) || email.includes(queryText) || id.includes(queryText)
        })
        .slice(0, 10)

      return json(req, { results })
    }

    return json(req, { error: "Unknown action." }, 400)
  } catch (err) {
    logError("check-in-data", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

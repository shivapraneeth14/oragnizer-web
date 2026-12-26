import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { lookupAuthUser, AUTH_UNAVAILABLE_MESSAGE, json } from "../_shared/access-utils.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const wholeNumber = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback)

// Door-list data. Permission checks, exact totals and paging all happen in the
// database; ticket codes are never returned.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: getCorsHeaders(req) })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const { user, unavailable } = await lookupAuthUser(supabase, req)
    if (unavailable) return json(req, { error: AUTH_UNAVAILABLE_MESSAGE }, 503)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "check-in-data")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const communityId = typeof body?.community_id === "string" && UUID_RE.test(body.community_id) ? body.community_id : null
    const eventId = typeof body?.event_id === "string" && UUID_RE.test(body.event_id) ? body.event_id : null
    const action = typeof body?.action === "string" ? body.action : "events"
    const query = typeof body?.query === "string" ? body.query.trim().slice(0, 100) : ""
    if (!communityId) return json(req, { error: "community_id is required." }, 400)

    if (action === "events") {
      const { data, error } = await supabase.rpc("checkin_events", { p_actor: user.id, p_community_id: communityId })
      if (error) throw error
      return json(req, { events: data ?? [] })
    }

    if (action !== "records" && action !== "lookup") return json(req, { error: "Unknown action." }, 400)
    if (action === "lookup" && !query) return json(req, { error: "Enter a name or booking ID to search." }, 400)

    const { data, error } = await supabase.rpc("checkin_attendees", {
      p_actor: user.id,
      p_community_id: communityId,
      p_event_id: eventId,
      p_mode: action,
      p_query: query || null,
      p_limit: action === "lookup" ? 10 : wholeNumber(body?.limit, 50),
      p_offset: action === "lookup" ? 0 : wholeNumber(body?.offset, 0),
    })
    if (error) throw error
    if (eventId && data?.allowed !== true) {
      return json(req, { error: "You can't open check-in for this event. It may have ended, been cancelled, or your access may have changed." }, 403)
    }
    return json(req, {
      rows: data?.rows ?? [],
      total: data?.total ?? 0,
      checked_in: data?.checked_in ?? 0,
      matches: data?.matches ?? 0,
    })
  } catch (err) {
    logError("check-in-data", err)
    return json(req, { error: "Could not load check-in data. Try again." }, 500)
  }
})

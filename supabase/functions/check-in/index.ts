import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { logError } from "../_shared/logger.ts"
import { lookupAuthUser, AUTH_UNAVAILABLE_MESSAGE, json } from "../_shared/access-utils.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuidOrNull = (v: unknown): string | null => (typeof v === "string" && UUID_RE.test(v) ? v : null)

/** Refusals that say nothing about the ticket holder: returned as plain errors. */
const REFUSAL_STATUS: Record<string, number> = {
  invalid_code: 400,
  wrong_event: 400,
  wrong_community: 400,
  not_authorized: 403,
}

// Accepts either a scanned code or, for manual check-in, a booking id. The
// database decides everything under one lock, so permission, ticket state and
// attendance can never disagree.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey" }) })
  }
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const { user, unavailable } = await lookupAuthUser(supabase, req)
    if (unavailable) return json(req, { error: AUTH_UNAVAILABLE_MESSAGE }, 503)
    if (!user) return json(req, { error: "Invalid session" }, 401)

    const rl = await checkRateLimit(user.id, "check-in")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    const qrCode = typeof body?.qr_code === "string" ? body.qr_code.trim() : ""
    const registrationId = uuidOrNull(body?.registration_id)
    if (!qrCode && !registrationId) return json(req, { error: "Scan a ticket or choose a booking." }, 400)

    const { data, error } = await supabase.rpc("scan_ticket", {
      p_actor: user.id,
      p_qr_code: registrationId ? null : qrCode,
      p_registration_id: registrationId,
      p_event_id: uuidOrNull(body?.event_id),
      p_community_id: uuidOrNull(body?.community_id),
    })
    if (error || !data) {
      // Never report an outage as an invalid ticket.
      logError("check-in rpc", error)
      return json(req, { error: "Check-in could not be completed. Please scan again.", code: "retry" }, 503)
    }

    const refusal = REFUSAL_STATUS[data.code]
    if (refusal) return json(req, { error: data.message, code: data.code }, refusal)

    return json(req, {
      success: data.ok === true,
      code: data.code,
      message: data.message,
      attendee_name: data.attendee_name ?? null,
      event_title: data.event_title ?? null,
      event_id: data.event_id ?? null,
      registration_id: data.registration_id ?? null,
      already_checked_in: data.already_checked_in === true,
      checked_in_at: data.checked_in_at ?? null,
    })
  } catch (err) {
    logError("check-in", err)
    return json(req, { error: "Check-in could not be completed. Please scan again.", code: "retry" }, 503)
  }
})

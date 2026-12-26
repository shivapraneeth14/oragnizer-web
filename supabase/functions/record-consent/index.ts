import { authUnavailable, AUTH_UNAVAILABLE_MESSAGE } from "../_shared/access-utils.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { CONSENT_VERSION, isValidConsentSource } from "../_shared/consent.ts"
import { logError } from "../_shared/logger.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


function jsonBase(body: unknown, status = 200, corsHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })
}

function bearerToken(req: Request): string {
  const header = req.headers.get("Authorization") ?? ""
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : ""
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "GET, POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  const json = (body: unknown, status = 200) : Response => jsonBase(body, status, corsHeaders)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })

  const jwt = bearerToken(req)
  if (!jwt) return json({ error: "Missing bearer token." }, 401)

  const { data: userData, error: userError } = await supabase.auth.getUser(jwt)
  if (authUnavailable(userError)) return json({ error: AUTH_UNAVAILABLE_MESSAGE }, 503)
  if (userError || !userData.user) {
    return json({ error: "Invalid or expired token." }, 401)
  }
  const user = userData.user

  // GET — consent status for the current user. Used by clients after OAuth
  // to decide whether the consent gate must be shown.
  //   consent   = the user has ever consented (any version)
  //   upToDate  = the user has consented to the CURRENT CONSENT_VERSION
  // Clients show the gate when consent is false OR upToDate is false, so a
  // policy version bump re-prompts every existing user exactly once.
  if (req.method === "GET") {
    const { data, error } = await supabase
      .from("consent_log")
      .select("consent_version")
      .eq("user_id", user.id)
      .order("accepted_at", { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error) {
      logError("record-consent read", error)
      return json({ error: "Could not check consent." }, 500)
    }
    return json({
      version: CONSENT_VERSION,
      consent: !!data,
      upToDate: data?.consent_version === CONSENT_VERSION,
    })
  }

  // POST — record consent for the current user (Google/OAuth-created accounts).
  // Idempotent per version: never writes a second row for the SAME version,
  // but inserts a NEW row when the user accepts an updated policy version
  // (unique index consent_log_user_version_key backs this up atomically).
  if (req.method === "POST") {
    let body: Record<string, unknown> = {}
    try {
      body = await req.json()
    } catch {
      // empty body allowed — defaults apply
    }
    // NOTE: only "source" is read from the client. accepted_at comes from the
    // column default (now()); consent_version is the server constant.
    const source = isValidConsentSource(body.source) ? body.source : "mobile"

    // The version the person was shown must be the one being recorded. A page left
    // open across a policy change has to show the new text first.
    if (body.consent_version !== undefined && body.consent_version !== CONSENT_VERSION) {
      return json({ error: "Our policies have changed. Please review the current version.", version: CONSENT_VERSION }, 409)
    }

    const { data: currentVersionRow } = await supabase
      .from("consent_log")
      .select("id")
      .eq("user_id", user.id)
      .eq("consent_version", CONSENT_VERSION)
      .maybeSingle()
    if (currentVersionRow) return json({ created: false, consent: true, upToDate: true })

    const { error: insertError } = await supabase.from("consent_log").insert({
      user_id: user.id,
      consent_version: CONSENT_VERSION,
      source,
    })
    if (insertError) {
      // A concurrent request may have inserted the same version first —
      // treat unique-violation as success (idempotent write).
      if (!insertError.message?.includes("duplicate key")) {
        logError("record-consent insert", insertError)
        return json({ error: "Could not record consent." }, 500)
      }
    }
    return json({ created: true, consent: true, upToDate: true })
  }

  return json({ error: "Method not allowed" }, 405)
})

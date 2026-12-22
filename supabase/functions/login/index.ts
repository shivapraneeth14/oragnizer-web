import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { isOrganizerAccount, NOT_ORGANIZER_MESSAGE } from "../_shared/organizer.ts"
import { logError } from "../_shared/logger.ts"
import { getCorsHeaders } from "../_shared/cors.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabaseAnonKey = requiredEnv("SUPABASE_ANON_KEY")
const anonClient = createClient(supabaseUrl, supabaseAnonKey)
const supabase = createClient(supabaseUrl, supabaseServiceKey)


// GoTrue messages are internal; surface only curated, non-enumerating text.
// The raw message stays in the console log for support.
const safeLoginMessage = (raw: string | undefined): string => {
  if (!raw) return "Unable to sign in. Check your details and try again."
  const lower = raw.toLowerCase()
  if (lower.includes("banned") || lower.includes("user_banned")) {
    return "This account has been suspended. Please contact customer support."
  }
  switch (raw) {
    case "Invalid login credentials":
      return "Incorrect email or password."
    case "Email not confirmed":
      return "Please verify your email before signing in."
    case "Email rate limit exceeded":
      return "Too many attempts. Please wait a moment and try again."
    default:
      return "Unable to sign in. Check your details and try again."
  }
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  const jsonResponse = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  const ip = getClientIp(req)
  const rl = await checkRateLimit(ip, "login")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  try {
    const { email, password } = await req.json()
    if (typeof email !== "string" || email.trim() === "") {
      return jsonResponse({ error: "Please enter your email address." }, 400)
    }
    if (typeof password !== "string" || password === "") {
      return jsonResponse({ error: "Please enter your password." }, 400)
    }
    if (password.length > 128) {
      return jsonResponse({ error: "Invalid email or password." }, 400)
    }

    // Per-email brute-force guard (spoof-proof): limit attempts against a
    // single address regardless of the caller's IP, so rotating x-forwarded-for
    // cannot mint fresh login buckets.
    const emailKey = email.trim().toLowerCase()
    const emailRl = await checkRateLimit(emailKey, "login-email")
    if (!emailRl.allowed) return rateLimitResponse(emailRl.retryAfter, req)

    const { data, error } = await anonClient.auth.signInWithPassword({
      email: email.trim(),
      password,
    })
    if (error) {
      logError("login", error.message)
      return jsonResponse({ error: safeLoginMessage(error.message) }, 400)
    }

    const user = data.user
    if (!user) {
      return jsonResponse({ error: "Something went wrong. Try again." }, 500)
    }

    // Organizer gate: owners, admins, and delegated access grantees may use
    // the organizer web. The session is revoked server-side so a
    // community-less user never leaves with a usable token.
    const isOrganizer = await isOrganizerAccount(supabase, user)
    if (!isOrganizer) {
      // Scope "local" revokes only the session just created here. The default
      // ("global") would also sign the user out of their other devices (e.g.
      // the mobile app) for merely attempting an organizer login.
      await supabase.auth.admin.signOut(data.session.access_token, "local")
      return jsonResponse({ error: NOT_ORGANIZER_MESSAGE }, 403)
    }

    return jsonResponse({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_at: Math.floor(data.session.expires_at ?? 0),
      token_type: "bearer",
    })
  } catch (err) {
    logError("login", err)
    return jsonResponse({ error: "Something went wrong. Try again." }, 500)
  }
})

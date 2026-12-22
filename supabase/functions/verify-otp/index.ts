import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { findUserByEmail } from "../_shared/users.ts"
import { generateResetToken, otpHash, otpMatches } from "../_shared/otp.ts"
import { logError } from "../_shared/logger.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


const jsonResponseBase = (body: Record<string, unknown>, status = 200, corsHeaders: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })

const RESET_TOKEN_TTL_SECONDS = 600
const MAX_ATTEMPTS = 5

const INVALID_CODE_MESSAGE = "Invalid or expired code. Try again."

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
  const jsonResponse = (body: Record<string, unknown>, status = 200) => jsonResponseBase(body, status, corsHeaders)
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  const ip = getClientIp(req)
  const rl = await checkRateLimit(ip, "verify-otp")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  try {
    const { email, code } = await req.json()

    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return jsonResponse({ error: "Please enter a valid email address." }, 400)
    }
    if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
      return jsonResponse({ error: "Please enter the 6-digit code from the email." }, 400)
    }

    const normalizedEmail = email.trim().toLowerCase()

    // Unknown email gets the identical generic failure as a wrong code — same
    // no-enumeration behavior as forgot-password.
    const user = await findUserByEmail(supabase, normalizedEmail)
    if (!user) return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)

    const { data: row } = await supabase
      .from("password_reset_otps")
      .select("otp_hash, otp_attempts, otp_expires_at")
      .eq("user_id", user.id)
      .maybeSingle()

    if (!row?.otp_hash || !row.otp_expires_at) {
      return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)
    }

    if (new Date(row.otp_expires_at).getTime() < Date.now()) {
      // Expired — clear the hash so it cannot be replayed, then reply generically.
      await supabase
        .from("password_reset_otps")
        .update({ otp_hash: null, updated_at: new Date().toISOString() })
        .eq("user_id", user.id)
      return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)
    }

    if ((row.otp_attempts ?? 0) >= MAX_ATTEMPTS) {
      // Generic reply (not a distinct 429): a specific "too many attempts"
      // response is only reachable for a real account with a live code, so it
      // would leak that the email exists. The code is unusable either way.
      return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)
    }

    const matches = await otpMatches(code.trim(), row.otp_hash)
    if (!matches) {
      const attempts = (row.otp_attempts ?? 0) + 1
      if (attempts >= MAX_ATTEMPTS) {
        // Locked out: destroy the code so the user must request a fresh one.
        await supabase
          .from("password_reset_otps")
          .update({ otp_attempts: attempts, otp_hash: null, updated_at: new Date().toISOString() })
          .eq("user_id", user.id)
        // Security trail: someone burned every attempt on this account's code.
        // service_role-only table; no client can read or forge these rows.
        await supabase.from("audit_log").insert({
          actor_id: user.id,
          action: "password_reset_otp_locked",
          target_type: "user",
          target_id: user.id,
          details: { attempts },
        })
        // Generic reply so the lockout cannot be used to confirm an account.
        return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)
      }
      await supabase
        .from("password_reset_otps")
        .update({ otp_attempts: attempts, updated_at: new Date().toISOString() })
        .eq("user_id", user.id)
      return jsonResponse({ error: INVALID_CODE_MESSAGE }, 400)
    }

    // Verified: consume the OTP (single-use) and mint the one-time reset token
    // that authorizes change-password.
    const token = generateResetToken()
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_SECONDS * 1000).toISOString()
    await supabase
      .from("password_reset_otps")
      .update({
        otp_hash: null,
        reset_token_hash: await otpHash(token),
        reset_token_expires_at: expiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", user.id)

    return jsonResponse({ token, expiresIn: RESET_TOKEN_TTL_SECONDS })
  } catch (err) {
    logError("verify-otp", err)
    return jsonResponse({ error: "Something went wrong. Try again." }, 500)
  }
})
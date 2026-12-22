import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"
import { CONSENT_VERSION, isValidConsentSource } from "../_shared/consent.ts"
import { logError } from "../_shared/logger.ts"
import { getCorsHeaders } from "../_shared/cors.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }

  const ip = getClientIp(req)
  const rl = await checkRateLimit(ip, "register")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  try {
    // NOTE: only these fields are read from the client. Any client-supplied
    // timestamp (e.g. "accepted_at") is deliberately ignored — the consent
    // record's accepted_at is always set server-side (column default now()).
    const {
      email, password, first_name, last_name, username,
      consent_accepted, consent_version, source,
    } = await req.json()

    const errors: string[] = []
    if (!email || typeof email !== "string") errors.push("Please enter your email address.")
    if (!password || typeof password !== "string") errors.push("Please enter a password.")
    if (!first_name || typeof first_name !== "string") errors.push("Please enter your first name.")
    if (!last_name || typeof last_name !== "string") errors.push("Please enter your last name.")
    if (!username || typeof username !== "string") errors.push("Please enter a username.")
    if (consent_accepted !== true) {
      errors.push("Please accept the Privacy Policy and Terms of Service to continue.")
    }
    if (consent_version !== CONSENT_VERSION) {
      errors.push("Please accept the current version of the Privacy Policy and Terms of Service.")
    }

    if (errors.length > 0) {
      return new Response(JSON.stringify({ error: errors[0] }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(email.trim())) {
      return new Response(JSON.stringify({ error: "Please enter a valid email address." }), {
        status: 400, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    if (password.length < 8) {
      return new Response(JSON.stringify({ error: "Password must be at least 8 characters." }), {
        status: 400, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    if (password.length > 128) {
      return new Response(JSON.stringify({ error: "Password must not exceed 128 characters." }), {
        status: 400, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    if (!/[A-Z]/.test(password)) {
      return new Response(JSON.stringify({ error: "Password needs at least one capital letter." }), {
        status: 400, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const { data: existingUser } = await supabase
      .from("profiles")
      .select("id")
      .eq("username", username.trim())
      .is("deleted_at", null)
      .maybeSingle()

    if (existingUser) {
      return new Response(JSON.stringify({ error: "This username is already taken. Try another." }), {
        status: 409, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const { data: existingEmail } = await supabase
      .from("profiles")
      .select("id")
      .eq("email", email.trim().toLowerCase())
      .maybeSingle()

    if (existingEmail) {
      return new Response(JSON.stringify({ error: "An account with this email already exists." }), {
        status: 409, headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: email.trim().toLowerCase(),
      password,
      email_confirm: true,
      // Server-only stamp: lets the B2 trigger (migration 202610120006)
      // distinguish this provisioned signup from a raw /auth/v1/signup attempt.
      // Clients cannot set app_metadata.
      app_metadata: { cluvo_provisioned: true },
      user_metadata: {
        first_name: first_name.trim(),
        last_name: last_name.trim(),
        username: username.trim(),
      },
    })

    if (authError) {
      if (authError.message.includes("already registered")) {
        return new Response(JSON.stringify({ error: "An account with this email already exists." }), {
          status: 409, headers: { "Content-Type": "application/json", ...corsHeaders },
        })
      }

      // Race backstop: the username pre-check above can lose to a concurrent
      // signup that claims the same username first (profiles.username is
      // unique, 202607230004). The createUser call then fails with a generic
      // DB error rather than a friendly one — re-check and surface a clean 409.
      const { data: racedUsername } = await supabase
        .from("profiles")
        .select("id")
        .eq("username", username.trim())
        .maybeSingle()

      if (racedUsername) {
        return new Response(JSON.stringify({ error: "This username is already taken. Try another." }), {
          status: 409, headers: { "Content-Type": "application/json", ...corsHeaders },
        })
      }

      throw authError
    }

    await supabase.from("audit_log").insert({
      actor_id: authData.user!.id,
      action: "user_registered",
      target_type: "user",
      target_id: authData.user!.id,
      details: { email: email.trim().toLowerCase() },
    })

    // Consent record: server-side insert. accepted_at is the column default
    // (now()) — never a client-supplied value; consent_version is the server
    // constant, validated above against the client's copy.
    await supabase.from("consent_log").insert({
      user_id: authData.user!.id,
      consent_version: CONSENT_VERSION,
      source: isValidConsentSource(source) ? source : "mobile",
    })

    return new Response(JSON.stringify({ success: true, user_id: authData.user!.id }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  } catch (err) {
    logError("register", err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }
})

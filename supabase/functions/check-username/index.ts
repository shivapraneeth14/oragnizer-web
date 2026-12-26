import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, getClientIp, rateLimitResponse } from "../_shared/rate-limit.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" })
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
  const rl = await checkRateLimit(ip, "check-username")
  if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

  try {
    const { username } = await req.json()

    if (!username || typeof username !== "string") {
      return new Response(JSON.stringify({ error: "Please enter a username." }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    // Never trust a client-supplied id: derive the caller from their session so
    // "is this my own username?" cannot be forged. Anonymous callers (signup
    // flow) get no exclusion, which is correct there.
    let currentUserId: string | null = null
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
    if (token) {
      const { data: { user } } = await supabase.auth.getUser(token)
      if (user) currentUserId = user.id
    }

    // The same rule the database enforces when the name is saved.
    if (!/^[A-Za-z0-9_.]{3,30}$/.test(username.trim())) {
      return new Response(JSON.stringify({
        available: false,
        error: "Use 3 to 30 letters, numbers, dots or underscores.",
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const { data, error } = await supabase.rpc("username_available", { p_username: username, p_for: currentUserId })
    if (error) throw error

    return new Response(JSON.stringify({ available: data }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  } catch (err) {
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }
})

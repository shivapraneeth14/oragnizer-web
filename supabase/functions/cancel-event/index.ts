import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


// REF-2 / TIX-15: an organizer asks for a cancellation. New sales stop at once;
// tickets are cancelled and refunded only after an administrator approves
// (decide_event_cancellation, called from the admin console).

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

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const token = authHeader.slice(7)
    const { data: { user }, error: userError } = await supabase.auth.getUser(token)
    if (userError || !user) {
      return new Response(JSON.stringify({ error: "Invalid session" }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const rl = await checkRateLimit(user.id, "cancel-event")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { event_id, reason } = await req.json().catch(() => ({}))
    if (!event_id) {
      return new Response(JSON.stringify({ error: "Event ID required" }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }

    const { data: result, error: requestErr } = await supabase.rpc("request_event_cancellation", {
      p_actor: user.id,
      p_event_id: event_id,
      p_reason: typeof reason === "string" ? reason : null,
    })
    if (requestErr) {
      console.error("request_event_cancellation failed:", requestErr.message)
      return new Response(JSON.stringify({ error: "We could not send your request. Please try again." }), {
        status: 503,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }
    if (result?.error) {
      return new Response(JSON.stringify({ error: result.error }), {
        status: result.code || 400,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      })
    }
    return new Response(
      JSON.stringify({
        success: true,
        status: "pending_approval",
        request_id: result.request_id,
        already_requested: result.already_requested ?? false,
        message: "Your request was sent to Chigzo. Ticket sales are paused until it is decided.",
      }),
      { status: 202, headers: { "Content-Type": "application/json", ...corsHeaders } },
    )
  } catch (err: any) {
    console.error("Cancel-event handler error:", err)
    return new Response(JSON.stringify({ error: "Something went wrong. Try again." }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })
  }
})

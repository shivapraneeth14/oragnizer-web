import { getCorsHeaders } from "../_shared/cors.ts"
import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { changePayoutAccount } from "../_shared/payout-account.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)


Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req, { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey" })
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "switch-active-beneficiary")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { community_id, beneficiary_id } = await req.json()
    if (!community_id || !beneficiary_id) {
      return new Response(JSON.stringify({ error: "community_id and beneficiary_id are required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { status, body } = await changePayoutAccount(supabase, {
      p_user_id: user.id,
      p_community_id: community_id,
      p_action: "switch",
      p_beneficiary_id: beneficiary_id,
    })
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    console.error("switch-active-beneficiary error:", err)
    return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})

import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { logError } from "../_shared/logger.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { changePayoutAccount } from "../_shared/payout-account.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "create-beneficiary")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { community_id, bank_account_number, bank_ifsc, bank_account_holder, label } = await req.json()
    if (!community_id || !bank_account_number || !bank_ifsc || !bank_account_holder) {
      return new Response(JSON.stringify({ error: "community_id, bank_account_number, bank_ifsc, bank_account_holder are required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const cleanAccount = String(bank_account_number).trim()
    if (!/^\d{9,18}$/.test(cleanAccount)) {
      return new Response(JSON.stringify({ error: "Bank account number must be between 9 and 18 digits" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const ifscUpper = String(bank_ifsc).trim().toUpperCase()
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscUpper)) {
      return new Response(JSON.stringify({ error: "Invalid IFSC code format" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const cleanHolder = String(bank_account_holder).trim()
    if (cleanHolder.length === 0 || cleanHolder.length > 100) {
      return new Response(JSON.stringify({ error: "Account holder name must be between 1 and 100 characters" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const { status, body } = await changePayoutAccount(supabase, {
      p_user_id: user.id,
      p_community_id: community_id,
      p_action: "add",
      p_holder: cleanHolder,
      p_full_number: cleanAccount, // encrypted by the database; only the last four digits are shown
      p_ifsc: ifscUpper,
      p_label: label ? String(label).trim() : null,
    })
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } })
  } catch (err) {
    logError("create-beneficiary", err)
    return new Response(JSON.stringify({ error: "Something went wrong. Please check the details and try again." }), { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } })
  }
})

import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { logError } from "../_shared/logger.ts"
import { getAuthUser, json } from "../_shared/access-utils.ts"
import { resolveAccessRelations } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405)

  try {
    const user = await getAuthUser(supabase, req)
    if (!user) return json(req, { error: "Unauthorized. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "organizer-access")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { relations, error } = await resolveAccessRelations(supabase, user)
    if (error) {
      logError("organizer-access", error)
      return json(req, { error: "Could not load your access. Try again." }, 500)
    }

    return json(req, { relations })
  } catch (err) {
    logError("organizer-access", err)
    return json(req, { error: "Something went wrong. Try again." }, 500)
  }
})

import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { isCommunityOwner } from "../_shared/authz.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))
const PAGE = 1000
const CHUNK = 200

type Rows = PromiseLike<{ data: Record<string, unknown>[] | null; error: unknown }>

/** Reads every page: PostgREST silently stops at 1000 rows otherwise. */
async function all(page: (from: number, to: number) => Rows): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1)
    if (error) throw error
    out.push(...(data ?? []))
    if ((data?.length ?? 0) < PAGE) return out
  }
}

// RBAC-3 / FEAT-22: customer email addresses are only for the owner of the
// community the customer joined or booked with. Everyone else gets their own
// row and works with names.
Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders } })

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Unauthorized." }, 401)
    const { data: { user }, error: userError } = await supabase.auth.getUser(authHeader.slice(7))
    if (userError || !user) return json({ error: "Invalid session." }, 401)

    const rl = await checkRateLimit(user.id, "organizer-contacts")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const { data: owned, error: ownedError } = await supabase
      .from("communities").select("id").eq("owner_id", user.id).is("deleted_at", null)
    if (ownedError) throw ownedError

    const userIds = new Set<string>([user.id])
    for (const { id } of owned ?? []) {
      if (!(await isCommunityOwner(supabase, user.id, id))) continue // suspended owner
      const [members, registrations] = await Promise.all([
        all((a, b) => supabase.from("community_members").select("user_id").eq("community_id", id).order("user_id").range(a, b)),
        all((a, b) => supabase.from("registrations").select("id, user_id, events!inner(community_id)")
          .eq("events.community_id", id).is("deleted_at", null).order("id").range(a, b)),
      ])
      for (const r of [...members, ...registrations]) if (r.user_id) userIds.add(r.user_id as string)
    }

    const ids = Array.from(userIds)
    const contacts: unknown[] = []
    for (let i = 0; i < ids.length; i += CHUNK) {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, email, first_name, last_name, username, avatar_url")
        .in("id", ids.slice(i, i + CHUNK))
        .is("deleted_at", null)
      if (error) throw error
      contacts.push(...(data ?? []))
    }
    return json({ contacts })
  } catch (err) {
    console.error("organizer-contacts failed:", (err as { message?: string })?.message ?? err)
    return json({ error: "Something went wrong." }, 500)
  }
})

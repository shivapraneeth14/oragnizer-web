import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { getCorsHeaders } from "./cors.ts"
import { requiredEnv } from "./env.ts"
import { adminMfaSatisfied } from "./admin-mfa.ts"
import { isCommunityOwner } from "./authz.ts"

export function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...getCorsHeaders(req) },
  })
}

type AuthUser = { id: string; email?: string | null; email_confirmed_at?: string | null; confirmed_at?: string | null; app_metadata?: Record<string, unknown> | null }

export const AUTH_UNAVAILABLE_MESSAGE = "We couldn't check your sign-in just now. Please try again."

// A lookup that never got an answer (network, timeout, server error, rate limit) says nothing
// about the token. Only a real refusal of the token means the session is invalid.
export function authUnavailable(error: { status?: number } | null | undefined): boolean {
  return !!error && (!error.status || error.status >= 500 || error.status === 429)
}

export async function lookupAuthUser(
  supabase: SupabaseClient,
  req: Request,
): Promise<{ user: AuthUser | null; unavailable: boolean }> {
  const authHeader = req.headers.get("Authorization")
  if (!authHeader || !authHeader.startsWith("Bearer ")) return { user: null, unavailable: false }
  const token = authHeader.slice(7)
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data.user) return { user: null, unavailable: authUnavailable(error) }
  return { user: data.user as unknown as AuthUser, unavailable: false }
}

export async function getAuthUser(supabase: SupabaseClient, req: Request): Promise<AuthUser | null> {
  return (await lookupAuthUser(supabase, req)).user
}

export async function isPlatformAdmin(supabase: SupabaseClient, userId: string): Promise<boolean> {
  const { data } = await supabase.from("profiles").select("is_admin").eq("id", userId).maybeSingle()
  return data?.is_admin === true
}

export async function canManageAccess(
  supabase: SupabaseClient,
  userId: string,
  communityId: string,
  req: Request,
): Promise<boolean> {
  if (await isCommunityOwner(supabase, userId, communityId)) return true
  return (await isPlatformAdmin(supabase, userId)) && (await adminMfaSatisfied(supabase, req))
}

/**
 * Best-effort realtime broadcast to one or more users so their open
 * organizer-web session refreshes access immediately. Payload intentionally
 * carries no permission data — the client re-fetches its full access list.
 */
export async function broadcastAccessChanged(
  userIds: Array<string | null | undefined>,
): Promise<void> {
  const ids = Array.from(new Set(userIds.filter((id): id is string => typeof id === "string" && id.length > 0)))
  if (ids.length === 0) return
  try {
    const supabaseUrl = requiredEnv("SUPABASE_URL")
    const serviceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
    await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        messages: ids.map((id) => ({
          topic: `access-user-${id}`,
          event: "access-changed",
          payload: { at: Date.now() },
          private: false,
        })),
      }),
    })
  } catch {
    // Realtime is a latency optimization; polling/focus refresh remains.
  }
}

export async function getRequesterProfile(supabase: SupabaseClient, userId: string): Promise<{
  deleted_at: string | null
  deletion_grace_started_at: string | null
} | null> {
  const { data } = await supabase
    .from("profiles")
    .select("deleted_at, deletion_grace_started_at")
    .eq("id", userId)
    .maybeSingle()
  return data as { deleted_at: string | null; deletion_grace_started_at: string | null } | null
}

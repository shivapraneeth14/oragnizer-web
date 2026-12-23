import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { resolveAccessRelations } from "./authz.ts"

export const NOT_ORGANIZER_MESSAGE =
  "You can't sign in here with this account. It doesn't have a community yet — sign up as an organizer to create one."

// Shown to soft-deleted (admin-blocked) accounts. Deliberately generic —
// never confirms what action was taken or by whom.
export const SUSPENDED_MESSAGE =
  "This account has been suspended. Please contact customer support."

type OrganizerUser = {
  id: string
  email?: string | null
  email_confirmed_at?: string | null
  confirmed_at?: string | null
  app_metadata?: Record<string, unknown> | null
}

/**
 * True when the user has any organizer-side relationship: a community they own,
 * a platform admin, or an active delegated access grant (community- or
 * event-scoped, including pending email grants that bind on this login).
 */
export async function isOrganizerAccount(
  supabase: SupabaseClient,
  user: OrganizerUser | string,
): Promise<boolean> {
  if (typeof user === "string") {
    const { data: owned } = await supabase
      .from("communities")
      .select("id")
      .eq("owner_id", user)
      .is("deleted_at", null)
      .limit(1)
    if (owned && owned.length > 0) return true

    const { data: profile } = await supabase
      .from("profiles")
      .select("is_admin")
      .eq("id", user)
      .maybeSingle()
    if (profile?.is_admin === true) return true

    const { data: grant } = await supabase
      .from("organizer_access_grants")
      .select("id")
      .eq("user_id", user)
      .is("revoked_at", null)
      .limit(1)
      .maybeSingle()
    return Boolean(grant)
  }

  const { relations, error } = await resolveAccessRelations(supabase, user)
  if (!error && relations.length > 0) return true

  // Admin fallback (admins may not have a relation, or grant binding failed).
  const { data: profile } = await supabase
    .from("profiles")
    .select("is_admin")
    .eq("id", user.id)
    .maybeSingle()
  return profile?.is_admin === true
}

import type { Profile } from "shared"
import { supabase } from "../supabase"
import { fetchAllRows } from "./fetch-all"

// Client-side profile reads can no longer see email/is_admin
// (profiles columns are projected away for anon/authenticated). The admin
// portal reads them through the admin-only service-role endpoint.
export type AdminProfile = Pick<
  Profile,
  "id" | "email" | "first_name" | "last_name" | "username" | "avatar_url" | "is_admin" | "created_at"
> & {
  deleted_at: string | null
  deletion_grace_started_at: string | null
  suspended_at?: string | null
  suspended_by?: string | null
  suspension_reason?: string | null
}

export interface AdminProfileFilter {
  /** Return deleted users too (single-id fetches always do). */
  includeDeleted?: boolean
  /** Return ONLY suspended users. */
  deletedOnly?: boolean
  /** Return ONLY users scheduled for deletion (grace period). */
  scheduledOnly?: boolean
}

/** Throws when the list cannot be read, so a failure never looks like "no users". */
export function fetchAdminProfiles(id?: string, filter?: AdminProfileFilter): Promise<AdminProfile[]> {
  return fetchAllRows<AdminProfile>((from, to) => {
    const query = supabase
      .rpc("get_admin_profiles", {
        p_include_deleted: filter?.includeDeleted || !!id,
        p_deleted_only: !!filter?.deletedOnly,
        p_scheduled_only: !!filter?.scheduledOnly,
      })
      .order("created_at", { ascending: false })
      .order("id")
      .range(from, to)
    return id ? query.eq("id", id) : query
  })
}

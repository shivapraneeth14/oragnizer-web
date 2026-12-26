import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"

export const ACCESS_PERMISSIONS = [
  "events.view",
  "events.create",
  "events.edit",
  "events.cancel",
  "check_in.scan",
  "check_in.view",
  "members.view",
  "members.manage",
  "media.manage",
  "payout.view",
  "payout.manage",
  "community.edit",
  "discussions.moderate",
  "coupons.manage",
] as const

export type AccessPermission = (typeof ACCESS_PERMISSIONS)[number]

export const ACCESS_PERMISSION_SET = new Set<string>(ACCESS_PERMISSIONS)

/** Permissions that may apply to a single-event grant. */
export const EVENT_SCOPED_PERMISSIONS = new Set<string>([
  "events.view",
  "events.edit",
  "events.cancel",
  "check_in.scan",
  "check_in.view",
  "discussions.moderate",
  "coupons.manage",
])

/** RBAC-10: confirming or disputing a payout belongs to the owner alone. */
export const OWNER_ONLY_PERMISSIONS = new Set<string>(["payout.manage"])

export const OWNER_ONLY_NOTE =
  "Ownership transfer, deleting the community, and bank/beneficiary details stay owner-only."

export interface CommunitySummary {
  id: string
  name: string
  category: string | null
  city: string | null
  state: string | null
  country: string | null
  community_avatar_url: string | null
  banner_url: string | null
  member_count: number | null
  deletion_grace_started_at: string | null
  closed_at: string | null
  is_hidden: boolean | null
}

export interface EventSummary {
  id: string
  title: string
  start_date: string | null
  end_date: string | null
  status: string | null
}

export type AccessRelation =
  | {
      kind: "owner"
      community: CommunitySummary
      permissions: AccessPermission[]
    }
  | {
      kind: "staff"
      community: CommunitySummary
      communityPermissions: AccessPermission[]
      eventGrants: Array<{
        grantId: string
        event: EventSummary
        permissions: AccessPermission[]
      }>
      grantIds: string[]
    }

export interface AccessGrantRow {
  id: string
  community_id: string
  event_id: string | null
  email: string
  user_id: string | null
  permissions: string[]
  granted_by: string | null
  created_at: string
  updated_at: string
  activated_at: string | null
  revoked_at: string | null
  revoked_by: string | null
  expires_at: string | null
}

const COMMUNITY_SUMMARY_COLUMNS =
  "id, name, category, city, state, country, community_avatar_url, banner_url, member_count, deletion_grace_started_at, closed_at, is_hidden"

const EVENT_SUMMARY_COLUMNS = "id, title, start_date, end_date, status"

function isConfirmedEmail(user: { email?: string | null; email_confirmed_at?: string | null; confirmed_at?: string | null; app_metadata?: Record<string, unknown> | null }): boolean {
  if (!user.email) return false
  if (user.email_confirmed_at || user.confirmed_at) return true
  const provider = String(user.app_metadata?.provider ?? "")
  return provider === "google" || provider === "github"
}

function isGrantActive(grant: AccessGrantRow, now = Date.now()): boolean {
  if (grant.revoked_at) return false
  if (grant.expires_at && new Date(grant.expires_at).getTime() <= now) return false
  return true
}

export async function logOrganizerActivity(
  supabase: SupabaseClient,
  entry: {
    communityId: string
    actorId: string | null
    action: string
    targetType?: string | null
    targetId?: string | null
    summary: string
    details?: Record<string, unknown>
  },
): Promise<void> {
  try {
    await supabase.from("organizer_activity").insert({
      community_id: entry.communityId,
      actor_id: entry.actorId,
      action: entry.action,
      target_type: entry.targetType ?? null,
      target_id: entry.targetId ?? null,
      summary: entry.summary,
      details: entry.details ?? {},
    })
  } catch {
    // Activity logging is best-effort and must never break the primary action.
  }
}

export async function notifyUser(
  supabase: SupabaseClient,
  input: { userId: string; type: string; title: string; body: string },
): Promise<void> {
  try {
    await supabase.from("notifications").insert({
      user_id: input.userId,
      type: input.type,
      title: input.title,
      body: input.body,
    })
  } catch {
    // Notifications are best-effort.
  }
}

/**
 * Resolves every community the user can access on organizer-web:
 * - owned communities (owner = all permissions)
 * - active community/event-scoped grants
 *
 * Also binds pending email-only grants once the user has a verified account
 * email matching the grant email.
 */
export async function resolveAccessRelations(
  supabase: SupabaseClient,
  user: {
    id: string
    email?: string | null
    email_confirmed_at?: string | null
    confirmed_at?: string | null
    app_metadata?: Record<string, unknown> | null
  },
): Promise<{ relations: AccessRelation[]; error: string | null }> {
  const email = (user.email ?? "").trim().toLowerCase()

  if (email && isConfirmedEmail(user)) {
    const { data: pending } = await supabase
      .from("organizer_access_grants")
      .select("*")
      .is("user_id", null)
      .is("revoked_at", null)
      .eq("email", email)

    for (const grant of (pending ?? []) as AccessGrantRow[]) {
      const { error: bindErr } = await supabase
        .from("organizer_access_grants")
        .update({ user_id: user.id, activated_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", grant.id)
        .is("user_id", null)
      if (!bindErr) {
        await logOrganizerActivity(supabase, {
          communityId: grant.community_id,
          actorId: user.id,
          action: "access.activated",
          targetType: "access_grant",
          targetId: grant.id,
          summary: `Access activated for ${email}`,
          details: { permissions: grant.permissions, event_id: grant.event_id },
        })
      }
    }
  }

  const [{ data: ownedCommunities, error: ownedErr }, { data: grants, error: grantsErr }] = await Promise.all([
    supabase
      .from("communities")
      .select(COMMUNITY_SUMMARY_COLUMNS)
      .eq("owner_id", user.id)
      .is("deleted_at", null),
    supabase
      .from("organizer_access_grants")
      .select("*")
      .eq("user_id", user.id)
      .is("revoked_at", null),
  ])

  if (ownedErr) return { relations: [], error: ownedErr.message }
  if (grantsErr) return { relations: [], error: grantsErr.message }

  const activeGrants = ((grants ?? []) as AccessGrantRow[]).filter((g) => isGrantActive(g))
  const owned = (ownedCommunities ?? []) as CommunitySummary[]
  const ownedIds = new Set(owned.map((c) => c.id))

  const grantCommunityIds = Array.from(new Set(activeGrants.map((g) => g.community_id).filter((id) => !ownedIds.has(id))))
  const eventIds = Array.from(new Set(activeGrants.map((g) => g.event_id).filter((id): id is string => Boolean(id))))

  const [communitiesRes, eventsRes] = await Promise.all([
    grantCommunityIds.length > 0
      ? supabase.from("communities").select(COMMUNITY_SUMMARY_COLUMNS).in("id", grantCommunityIds).is("deleted_at", null)
      : Promise.resolve({ data: [], error: null }),
    eventIds.length > 0
      ? supabase.from("events").select(EVENT_SUMMARY_COLUMNS).in("id", eventIds).is("deleted_at", null)
      : Promise.resolve({ data: [], error: null }),
  ])

  if (communitiesRes.error) return { relations: [], error: communitiesRes.error.message }
  if (eventsRes.error) return { relations: [], error: eventsRes.error.message }

  const communityMap = new Map<string, CommunitySummary>()
  for (const c of (communitiesRes.data ?? []) as CommunitySummary[]) communityMap.set(c.id, c)
  const eventMap = new Map<string, EventSummary>()
  for (const e of (eventsRes.data ?? []) as EventSummary[]) eventMap.set(e.id, e)

  const relations: AccessRelation[] = []
  for (const c of owned) {
    relations.push({ kind: "owner", community: c, permissions: [...ACCESS_PERMISSIONS] })
  }

  const byCommunity = new Map<string, AccessGrantRow[]>()
  for (const grant of activeGrants) {
    if (ownedIds.has(grant.community_id)) continue
    const community = communityMap.get(grant.community_id)
    if (!community) continue
    const list = byCommunity.get(grant.community_id) ?? []
    list.push(grant)
    byCommunity.set(grant.community_id, list)
  }

  for (const [communityId, communityGrants] of Array.from(byCommunity.entries())) {
    const community = communityMap.get(communityId)!
    const communityPermissions = new Set<AccessPermission>()
    const eventGrants: Array<{ grantId: string; event: EventSummary; permissions: AccessPermission[] }> = []
    const grantIds: string[] = []

    for (const grant of communityGrants) {
      grantIds.push(grant.id)
      const perms = (grant.permissions ?? []).filter((p): p is AccessPermission =>
        ACCESS_PERMISSION_SET.has(p) && !OWNER_ONLY_PERMISSIONS.has(p) &&
        (!grant.event_id || EVENT_SCOPED_PERMISSIONS.has(p)))
      if (grant.event_id) {
        const event = eventMap.get(grant.event_id)
        if (!event) continue
        eventGrants.push({ grantId: grant.id, event, permissions: perms })
      } else {
        for (const p of perms) communityPermissions.add(p)
      }
    }

    if (communityPermissions.size === 0 && eventGrants.length === 0) continue

    relations.push({
      kind: "staff",
      community,
      communityPermissions: Array.from(communityPermissions),
      eventGrants,
      grantIds,
    })
  }

  relations.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "owner" ? -1 : 1
    return a.community.name.localeCompare(b.community.name)
  })

  return { relations, error: null }
}

export async function userHasCommunityPermission(
  supabase: SupabaseClient,
  userId: string,
  communityId: string,
  permission: string,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("user_has_community_permission", {
    p_user_id: userId,
    p_community_id: communityId,
    p_permission: permission,
  })
  if (error) return false
  return data === true
}

export async function userHasEventPermission(
  supabase: SupabaseClient,
  userId: string,
  eventId: string,
  permission: string,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("user_has_event_permission", {
    p_user_id: userId,
    p_event_id: eventId,
    p_permission: permission,
  })
  if (error) return false
  return data === true
}

export async function isCommunityOwner(
  supabase: SupabaseClient,
  userId: string,
  communityId: string,
): Promise<boolean> {
  const { data } = await supabase
    .from("communities")
    .select("id")
    .eq("id", communityId)
    .eq("owner_id", userId)
    .is("deleted_at", null)
    .maybeSingle()
  if (!data) return false
  const { data: suspended, error } = await supabase.rpc("is_user_suspended", { p_user_id: userId })
  return !error && suspended === false
}

export async function getEventCommunityId(
  supabase: SupabaseClient,
  eventId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("events")
    .select("community_id")
    .eq("id", eventId)
    .is("deleted_at", null)
    .maybeSingle()
  return (data?.community_id as string | undefined) ?? null
}

/**
 * Validates/normalizes a permission list:
 * - drops unknown/retired permissions (e.g. "refunds.manage")
 * - drops owner-only permissions
 * - enforces that "discussions.moderate" requires "events.view"
 */
export function sanitizePermissions(input: unknown): AccessPermission[] {
  if (!Array.isArray(input)) return []
  const unique = new Set<string>()
  for (const value of input) {
    if (typeof value === "string" && ACCESS_PERMISSION_SET.has(value) && !OWNER_ONLY_PERMISSIONS.has(value)) unique.add(value)
  }
  if (unique.has("discussions.moderate")) unique.add("events.view")
  return ACCESS_PERMISSIONS.filter((p) => unique.has(p))
}

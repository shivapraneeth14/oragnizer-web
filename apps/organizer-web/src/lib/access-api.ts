import { supabase } from "../supabase"
import { supabaseFetch } from "../supabase-fetch"
import type {
  AccessGrantListRow,
  AccessRelation,
  ActivityRow,
  LegacyTeamRow,
} from "./access"

export class AccessApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "AccessApiError"
    this.status = status
  }
}

async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.access_token) throw new AccessApiError("Your session expired. Please sign in again.", 401)

  let res: Response
  try {
    res = await supabaseFetch(path, session.access_token, body)
  } catch {
    throw new AccessApiError("Connection error. Check your internet and try again.", 0)
  }

  let data: Record<string, unknown> = {}
  try {
    data = await res.json()
  } catch {
    // non-JSON error body
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      try { window.dispatchEvent(new Event("clvo:access-changed")) } catch { /* ignore */ }
    }
    const message = typeof data.error === "string" && data.error.trim()
      ? data.error
      : res.status === 429
        ? "Too many requests. Please wait a moment and try again."
        : res.status === 403
          ? "You don't have permission to do that."
          : "Something went wrong. Please try again."
    throw new AccessApiError(message, res.status)
  }

  return data as T
}

export async function fetchAccessRelations(): Promise<AccessRelation[]> {
  const data = await post<{ relations?: AccessRelation[] }>("/functions/v1/organizer-access", {})
  return Array.isArray(data.relations) ? data.relations : []
}

export interface LookupResult {
  found: boolean
  is_owner: boolean
  user?: {
    id: string
    first_name: string | null
    last_name: string | null
    username: string | null
    avatar_url: string | null
  }
}

export async function lookupAccessEmail(communityId: string, email: string): Promise<LookupResult> {
  return post<LookupResult>("/functions/v1/access-lookup", { community_id: communityId, email })
}

export interface AccessListResponse {
  owner_id: string
  grants: AccessGrantListRow[]
  legacy_team: LegacyTeamRow[]
}

export async function listAccessGrants(communityId: string): Promise<AccessListResponse> {
  return post<AccessListResponse>("/functions/v1/access-list", { community_id: communityId })
}

export interface GrantPayload {
  community_id: string
  email: string
  scope: "community" | "event"
  event_id?: string | null
  permissions: string[]
  expires_at?: string | null
  auto_expire?: boolean
}

export async function grantAccess(payload: GrantPayload): Promise<void> {
  await post("/functions/v1/access-grant", { ...payload })
}

export async function updateAccess(payload: {
  community_id: string
  grant_id: string
  scope: "community" | "event"
  event_id?: string | null
  permissions: string[]
  expires_at?: string | null
}): Promise<void> {
  await post("/functions/v1/access-update", { ...payload })
}

export async function revokeAccess(communityId: string, grantId: string): Promise<void> {
  await post("/functions/v1/access-revoke", { community_id: communityId, grant_id: grantId })
}

export interface ActivityResponse {
  items: ActivityRow[]
  count: number
}

export async function fetchOrganizerActivity(input: {
  community_id: string
  actor_id?: string | null
  group?: string
  from?: string
  to?: string
  limit?: number
  offset?: number
}): Promise<ActivityResponse> {
  return post<ActivityResponse>("/functions/v1/get-organizer-activity", { ...input })
}

export interface CheckInEventData {
  id: string
  title: string
  start_date: string
  total: number
  checked_in: number
  can_scan: boolean
  can_view: boolean
}

export async function fetchCheckInEvents(communityId: string): Promise<CheckInEventData[]> {
  const data = await post<{ events?: CheckInEventData[] }>("/functions/v1/check-in-data", {
    community_id: communityId,
    action: "events",
  })
  return data.events ?? []
}

export interface CheckInRecordData {
  id: string
  attendee_name: string
  event_title: string
  checked_in_at: string
  status: string
  event_id: string
}

export async function fetchCheckInRecords(communityId: string, eventId?: string | null): Promise<CheckInRecordData[]> {
  const data = await post<{ records?: CheckInRecordData[] }>("/functions/v1/check-in-data", {
    community_id: communityId,
    event_id: eventId ?? undefined,
    action: "records",
  })
  return data.records ?? []
}

export interface CheckInLookupResult {
  id: string
  user_id: string
  status: string
  qr_code: string | null
  profiles: {
    first_name?: string | null
    last_name?: string | null
    username?: string | null
    email?: string | null
  } | null
  events?: {
    community_id?: string | null
    status?: string | null
    start_date?: string | null
    end_date?: string | null
    title?: string | null
  } | null
}

export async function lookupCheckInAttendees(
  communityId: string,
  query: string,
  eventId?: string | null,
): Promise<CheckInLookupResult[]> {
  const data = await post<{ results?: CheckInLookupResult[] }>("/functions/v1/check-in-data", {
    community_id: communityId,
    event_id: eventId ?? undefined,
    action: "lookup",
    query,
  })
  return data.results ?? []
}

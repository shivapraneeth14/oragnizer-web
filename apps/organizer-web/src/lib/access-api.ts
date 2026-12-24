import { supabase } from "../supabase"
import { supabaseFetch } from "../supabase-fetch"
import type {
  AccessGrantListRow,
  AccessRelation,
  ActivityRow,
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
  // The list holds only events that have not ended, so by start time the ones
  // running now come first, then the next to start.
  return (data.events ?? []).sort((a, b) => Date.parse(a.start_date) - Date.parse(b.start_date))
}

export interface CheckInAttendee {
  id: string
  attendee_name: string
  username?: string
  /** Present only for the community owner. */
  email?: string
  event_title: string
  event_id: string
  status: string
  checked_in_at?: string
}

export interface CheckInPageResult {
  rows: CheckInAttendee[]
  /** Exact totals for the chosen event(s), independent of the page or filter. */
  total: number
  checked_in: number
  /** Rows matching the filter across all pages. */
  matches: number
}

async function fetchAttendees(body: Record<string, unknown>): Promise<CheckInPageResult> {
  const data = await post<Partial<CheckInPageResult>>("/functions/v1/check-in-data", body)
  return { rows: data.rows ?? [], total: data.total ?? 0, checked_in: data.checked_in ?? 0, matches: data.matches ?? 0 }
}

export function fetchCheckInRecords(
  communityId: string,
  options: { eventId?: string; query?: string; offset?: number; limit?: number } = {},
): Promise<CheckInPageResult> {
  return fetchAttendees({
    community_id: communityId,
    action: "records",
    event_id: options.eventId,
    query: options.query,
    offset: options.offset ?? 0,
    limit: options.limit ?? 50,
  })
}

export function lookupCheckInAttendees(communityId: string, query: string, eventId?: string): Promise<CheckInPageResult> {
  return fetchAttendees({ community_id: communityId, action: "lookup", event_id: eventId, query })
}

export interface CheckInResponse {
  success: boolean
  code: string
  message: string
  attendee_name?: string | null
  event_title?: string | null
  already_checked_in?: boolean
}

/** Checks in by scanned code, or by booking id when chosen from the list. */
export function submitCheckIn(
  communityId: string,
  ticket: { qrCode: string } | { registrationId: string },
  eventId?: string,
): Promise<CheckInResponse> {
  return post<CheckInResponse>("/functions/v1/check-in", {
    community_id: communityId,
    event_id: eventId,
    ...("qrCode" in ticket ? { qr_code: ticket.qrCode } : { registration_id: ticket.registrationId }),
  })
}

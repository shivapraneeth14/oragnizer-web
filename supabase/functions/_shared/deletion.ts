import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { getCorsHeaders } from "./cors.ts"

// Shared helpers for the 30-day grace-period deletion model.
//
// GRACE_DAYS is the number of days between a deletion request and the
// permanent purge. Set once; the purge job reads the same value.

export const GRACE_DAYS = 30

// Version of the deletion terms shown in the tick box before scheduling a
// deletion. Stored in the deletion_requested audit row for later inspection.
export const DELETION_POLICY_VERSION = "2026-11-20"

const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000

// The instant at which a grace period that started at `startedAt` expires.
export function graceDueAt(startedAt: string | Date): Date {
  const start = startedAt instanceof Date ? startedAt : new Date(startedAt)
  return new Date(start.getTime() + GRACE_MS)
}

// True when a grace period that started at `startedAt` has fully elapsed.
export function isGraceExpired(
  startedAt: string | Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() - graceDueAt(startedAt).getTime() >= 0
}

// Extract a Cloudinary public_id from a stored asset URL.
// URL shape: https://res.cloudinary.com/<cloud>/<type>/upload/[<transform>/]v123/<public_id>.<ext>
// Handles folder paths (chigzo/events/posters/poster.jpg) and delivery URLs
// carrying a transformation (w_1080,q_auto/v123/...). Returns null for blank
// or non-Cloudinary URLs. The public_id is an opaque token (no user identity),
// so storing it for deferred cleanup is safe.
export function cloudinaryPublicId(url: string | null): string | null {
  if (!url) return null
  const [path] = url.split("?", 1)
  const marker = path.indexOf("/upload/")
  if (marker < 0) return null

  const afterUpload = path.slice(marker + "/upload/".length)
  const version = afterUpload.match(/(?:^|\/)v\d+\//)
  const publicPath = version
    ? afterUpload.slice(version.index! + version[0].length)
    : afterUpload

  const parts = publicPath.split("/").filter(Boolean)
  while (parts.length > 0 && /[=,]/.test(parts[0])) {
    // Leading transformation segment on an unversioned delivery URL.
    parts.shift()
  }
  if (parts.length === 0) return null

  const lastIndex = parts.length - 1
  parts[lastIndex] = parts[lastIndex].replace(/\.[a-zA-Z0-9]+$/, "")
  return parts.join("/") || null
}

export const DELETION_PENDING_MESSAGE =
  "Your account is scheduled for permanent deletion. You can restore it by logging in and choosing \"Keep my account\"."

// Check whether a user has an active deletion grace period.
// Returns the grace start timestamp, or null if not in grace.
export async function getDeletionGrace(
  supabase: SupabaseClient,
  userId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("profiles")
    .select("deletion_grace_started_at")
    .eq("id", userId)
    .maybeSingle()
  return data?.deletion_grace_started_at ?? null
}

// Returns true if the user is currently in a deletion grace period.
export async function isDeletionPending(
  supabase: SupabaseClient,
  userId: string,
): Promise<boolean> {
  return (await getDeletionGrace(supabase, userId)) !== null
}

// Standard 409 response for actions blocked by an active deletion grace.
export function deletionPendingResponse(req?: Request): Response {
  const corsHeaders = getCorsHeaders(req)
  return new Response(
    JSON.stringify({
      error: DELETION_PENDING_MESSAGE,
      deletion_grace: true,
    }),
    {
      status: 409,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    },
  )
}

// Standard 403 response for organizer-gated actions when grace is active.
// Distinct from the suspension message so the client can show the right UI.
export function deletionGraceForbiddenResponse(req?: Request): Response {
  const corsHeaders = getCorsHeaders(req)
  return new Response(
    JSON.stringify({
      error: DELETION_PENDING_MESSAGE,
      deletion_grace: true,
    }),
    {
      status: 403,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    },
  )
}

// --- Community closure (scheduled deletion) guards -------------------------

export const COMMUNITY_CLOSING_MESSAGE =
  "This community is scheduled for closure. Changes are frozen until the closure is cancelled or the grace period ends."

// True when a community is in its closure/grace window (scheduled for deletion),
// during which service-role mutations must be frozen to match the DB trigger.
export async function isCommunityInClosureGrace(
  supabase: SupabaseClient,
  communityId: string,
): Promise<boolean> {
  const { data } = await supabase
    .from("communities")
    .select("closed_at, deletion_grace_started_at")
    .eq("id", communityId)
    .maybeSingle()
  return Boolean(data?.closed_at || data?.deletion_grace_started_at)
}

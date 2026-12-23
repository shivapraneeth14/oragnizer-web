export type EventDisplayStatus = "draft" | "published" | "cancellation_pending" | "cancelling" | "cancelled" | "closed"

export interface EventLike {
  status?: string | null
  start_date?: string | null
  end_date?: string | null
  cancellation_requested_at?: string | null
}

/**
 * Returns true if the event has ended and is now closed.
 * Matches Mobile lifecycle logic:
 * - Cancelled events are NOT closed (they are cancelled).
 * - Completed status is closed.
 * - If current time > end_date (or start_date if no end_date), the event is closed.
 */
export function isEventClosed(event: EventLike, now: Date = new Date()): boolean {
  if (event.status === "cancelled") return false
  if (event.status === "cancelling") return false
  if (event.status === "completed") return true

  const cutoff = event.end_date || event.start_date
  if (cutoff) {
    const cutoffMs = new Date(cutoff).getTime()
    if (!Number.isNaN(cutoffMs) && now.getTime() > cutoffMs) {
      return true
    }
  }
  return false
}

/**
 * Events that can still be checked into. Uses the same lifecycle rule as the
 * rest of the app: closed events are excluded, cancelled/cancelling events
 * keep their existing (non-closed) behaviour.
 */
export function isCheckInEligible(event: EventLike, now: Date = new Date()): boolean {
  return !isEventClosed(event, now)
}

/**
 * Closed and cancelled events cannot be edited.
 */
export function canEditEvent(event: EventLike, now: Date = new Date()): boolean {
  if (event.status === "cancelled") return false
  if (event.status === "cancelling") return false
  if (isEventClosed(event, now)) return false
  return true
}

/**
 * Closed and cancelled events cannot be cancelled, nor can an event whose
 * cancellation is already waiting for approval.
 */
export function canCancelEvent(event: EventLike, now: Date = new Date()): boolean {
  if (event.cancellation_requested_at) return false
  if (event.status === "cancelled") return false
  if (event.status === "cancelling") return false
  if (isEventClosed(event, now)) return false
  return true
}

/**
 * Returns the effective display status for UI badges and labels.
 */
export function getEventDisplayStatus(event: EventLike, now: Date = new Date()): EventDisplayStatus {
  if (event.status === "cancelled") return "cancelled"
  if (event.status === "cancelling") return "cancelling"
  if (isEventClosed(event, now)) return "closed"
  if (event.status === "draft") return "draft"
  if (event.cancellation_requested_at) return "cancellation_pending"
  return "published"
}

export function getEventStatusLabel(status: EventDisplayStatus): string {
  switch (status) {
    case "closed":
      return "Closed"
    case "cancellation_pending":
      return "Cancellation requested"
    case "cancelling":
      return "Cancelling"
    case "cancelled":
      return "Cancelled"
    case "published":
      return "Published"
    case "draft":
      return "Draft"
  }
}

export const eventStatusColors: Record<EventDisplayStatus, string> = {
  draft: "bg-neutral-100 text-neutral-600",
  published: "bg-green-100 text-green-700",
  cancellation_pending: "bg-amber-100 text-amber-800",
  cancelling: "bg-amber-100 text-amber-800",
  cancelled: "bg-red-100 text-red-600",
  closed: "bg-neutral-100 text-neutral-600 border border-neutral-200",
}

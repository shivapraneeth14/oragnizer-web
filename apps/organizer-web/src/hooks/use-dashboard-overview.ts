import { useCallback, useEffect, useState } from "react"
import { supabase } from "../supabase"
import type { Event } from "shared"

export interface ActivityItem {
  id: string
  registrationId: string
  kind: "registration" | "check-in"
  at: string
  attendee: string
  eventId: string
  eventTitle: string
}

interface DashboardOverview {
  upcomingEvents: Event[]
  upcomingCount: number
  upcomingLoading: boolean
  upcomingError: string | null
  activity: ActivityItem[]
  activityLoading: boolean
  activityError: string | null
  refresh: () => void
}

interface RawProfile {
  first_name?: string | null
  last_name?: string | null
  username?: string | null
}

interface RawEvent {
  title?: string | null
}

interface RawRegistration {
  id: string
  registered_at?: string | null
  checked_in_at?: string | null
  event_id?: string | null
  profiles?: RawProfile | RawProfile[] | null
  events?: RawEvent | RawEvent[] | null
}

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function toActivity(raw: RawRegistration, kind: ActivityItem["kind"]): ActivityItem | null {
  const profile = one(raw.profiles)
  const event = one(raw.events)
  const at = kind === "check-in" ? raw.checked_in_at : raw.registered_at
  if (!at || !raw.event_id) return null

  const name =
    `${profile?.first_name || ""} ${profile?.last_name || ""}`.trim() ||
    profile?.username ||
    "Someone"

  return {
    id: `${kind}-${raw.id}`,
    registrationId: raw.id,
    kind,
    at,
    attendee: name,
    eventId: raw.event_id,
    eventTitle: event?.title || "your event",
  }
}

/**
 * Loads the dashboard's real content: the next few upcoming events (with an
 * exact total) and the latest registration/check-in activity for a community.
 */
export function useDashboardOverview(communityId?: string, refreshKey = 0): DashboardOverview {
  const [upcomingEvents, setUpcomingEvents] = useState<Event[]>([])
  const [upcomingCount, setUpcomingCount] = useState(0)
  const [upcomingLoading, setUpcomingLoading] = useState(true)
  const [upcomingError, setUpcomingError] = useState<string | null>(null)

  const [activity, setActivity] = useState<ActivityItem[]>([])
  const [activityLoading, setActivityLoading] = useState(true)
  const [activityError, setActivityError] = useState<string | null>(null)

  const [tick, setTick] = useState(0)
  const refresh = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    if (!communityId) {
      setUpcomingEvents([])
      setUpcomingCount(0)
      setUpcomingLoading(false)
      setUpcomingError(null)
      return
    }

    let alive = true
    setUpcomingLoading(true)
    setUpcomingError(null)

    supabase
      .from("events")
      .select("*", { count: "exact" })
      .eq("community_id", communityId)
      .gte("start_date", new Date().toISOString())
      .neq("status", "cancelled")
      .is("deleted_at", null)
      .order("start_date", { ascending: true })
      .limit(4)
      .then(({ data, count, error }) => {
        if (!alive) return
        if (error) {
          setUpcomingError(error.message)
        } else {
          setUpcomingEvents((data as Event[] | null) ?? [])
          setUpcomingCount(count ?? 0)
        }
        setUpcomingLoading(false)
      })

    return () => {
      alive = false
    }
  }, [communityId, refreshKey, tick])

  useEffect(() => {
    if (!communityId) {
      setActivity([])
      setActivityLoading(false)
      setActivityError(null)
      return
    }

    let alive = true
    setActivityLoading(true)
    setActivityError(null)

    const columns =
      "id, registered_at, checked_in_at, event_id, profiles(first_name, last_name, username), events!inner(title, community_id)"

    Promise.all([
      supabase
        .from("event_attendees")
        .select(columns)
        .eq("events.community_id", communityId)
        .is("events.deleted_at", null)
        .is("deleted_at", null)
        .in("status", ["confirmed", "attended"])
        .order("registered_at", { ascending: false })
        .limit(6),
      supabase
        .from("event_attendees")
        .select(columns)
        .eq("events.community_id", communityId)
        .is("events.deleted_at", null)
        .is("deleted_at", null)
        .in("status", ["confirmed", "attended"])
        .not("checked_in_at", "is", null)
        .order("checked_in_at", { ascending: false })
        .limit(6),
    ]).then(([registrations, checkIns]) => {
      if (!alive) return

      const error = registrations.error || checkIns.error
      if (error) {
        setActivityError(error.message)
        setActivityLoading(false)
        return
      }

      // A registration can appear in both feeds (registered and checked in
      // recently). Keep only its most recent event.
      const byRegistration = new Map<string, ActivityItem>()
      for (const raw of (registrations.data ?? []) as RawRegistration[]) {
        const item = toActivity(raw, "registration")
        if (item) byRegistration.set(item.registrationId, item)
      }
      for (const raw of (checkIns.data ?? []) as RawRegistration[]) {
        const item = toActivity(raw, "check-in")
        if (!item) continue
        const existing = byRegistration.get(item.registrationId)
        if (!existing || new Date(item.at).getTime() > new Date(existing.at).getTime()) {
          byRegistration.set(item.registrationId, item)
        }
      }

      const items = [...byRegistration.values()]
        .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
        .slice(0, 5)

      setActivity(items)
      setActivityLoading(false)
    })

    return () => {
      alive = false
    }
  }, [communityId, refreshKey, tick])

  return {
    upcomingEvents,
    upcomingCount,
    upcomingLoading,
    upcomingError,
    activity,
    activityLoading,
    activityError,
    refresh,
  }
}

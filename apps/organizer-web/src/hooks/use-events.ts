import { useState, useEffect, useCallback, useRef } from "react"
import { supabase } from "../supabase"
import { canEditEvent, canCancelEvent, isEventClosed } from "../lib/event-lifecycle"
import { buildEventQueryFilters, type EventFilters } from "../lib/event-filters"
import type { Event } from "shared"

export type EventFormData = {
  title: string
  description: string
  image_url: string
  video_url: string
  category: string
  start_date: string
  end_date: string
  location: string
  latitude: string
  longitude: string
  capacity: string
  price: string
  status: "draft" | "published"
  discussion_enabled: boolean
  discussion_restricted: boolean
}

export interface DescriptionFields {
  about: string
  highlights: string
  schedule: string
  bring: string
  notes: string
}

export function composeDescription(fields: DescriptionFields): string {
  const parts: string[] = []
  if (fields.about.trim()) parts.push(`## About\n${fields.about.trim()}`)
  if (fields.highlights.trim()) parts.push(`## What you'll get\n${fields.highlights.trim()}`)
  if (fields.schedule.trim()) parts.push(`## Schedule\n${fields.schedule.trim()}`)
  if (fields.bring.trim()) parts.push(`## What to bring\n${fields.bring.trim()}`)
  if (fields.notes.trim()) parts.push(`## Additional info\n${fields.notes.trim()}`)
  return parts.join('\n\n')
}

export function parseDescription(description: string): DescriptionFields {
  const fields: DescriptionFields = { about: '', highlights: '', schedule: '', bring: '', notes: '' }
  const sectionMap: Record<string, keyof DescriptionFields> = {
    'about': 'about',
    "what you'll get": 'highlights',
    'schedule': 'schedule',
    'what to bring': 'bring',
    'additional info': 'notes',
  }
  const sections = description.split(/\n(?=## )/)
  for (const section of sections) {
    const match = section.match(/^## (.+?)\n([\s\S]*)$/)
    if (match) {
      const title = match[1].toLowerCase().trim()
      const content = match[2].trim()
      const key = sectionMap[title]
      if (key) fields[key] = content
    }
  }
  return fields
}

export const emptyDescriptionFields: DescriptionFields = {
  about: '', highlights: '', schedule: '', bring: '', notes: '',
}

export const emptyForm: EventFormData = {
  title: "", description: "", image_url: "", video_url: "", category: "",
  start_date: "", end_date: "",
  location: "", latitude: "", longitude: "", capacity: "", price: "",
  status: "draft",
  discussion_enabled: false,
  discussion_restricted: false,
}

export function eventToForm(e: Event): EventFormData {
  return {
    title: e.title,
    description: e.description || "",
    image_url: e.image_url || "",
    video_url: e.video_url || "",
    category: e.category || "",
    start_date: toDatetimeLocal(e.start_date),
    end_date: e.end_date ? toDatetimeLocal(e.end_date) : "",
    location: e.location || "",
    latitude: e.latitude?.toString() || "",
    longitude: e.longitude?.toString() || "",
    capacity: e.capacity?.toString() || "",
    price: (e.price / 100).toString(),
    status: e.status === "cancelled" || e.status === "cancelling" || e.status === "completed" ? "draft" : e.status,
    discussion_enabled: e.discussion_enabled,
    discussion_restricted: e.discussion_restricted,
  }
}

export function toDatetimeLocal(dateStr: string): string {
  const d = new Date(dateStr)
  const pad = (n: number) => n.toString().padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const PAGE_SIZE = 20

export function useEvents(communityId: string | undefined, filters?: EventFilters) {
  const [events, setEvents] = useState<Event[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const pageRef = useRef(0)

  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const filtersKey = filters
    ? `${filters.preset}|${filters.search}|${filters.from}|${filters.to}`
    : ""

  const fetch = useCallback(async (append = false) => {
    if (!communityId) {
      setEvents([])
      setTotal(0)
      setHasMore(false)
      setLoading(false)
      setLoadingMore(false)
      return
    }
    if (append) { setLoadingMore(true) } else { setLoading(true); pageRef.current = 0 }
    const from = pageRef.current * PAGE_SIZE
    const to = from + PAGE_SIZE - 1
    const queryFilters = buildEventQueryFilters(filtersRef.current)

    let query = supabase
      .from("events")
      .select("*", { count: "exact" })
      .eq("community_id", communityId)
      .is("deleted_at", null)
    if (queryFilters.searchPattern) query = query.ilike("title", queryFilters.searchPattern)
    if (queryFilters.fromIso) query = query.gte("start_date", queryFilters.fromIso)
    if (queryFilters.toIso) query = query.lte("start_date", queryFilters.toIso)

    const { data, error, count } = await query
      .order("start_date", { ascending: false })
      .range(from, to)
    if (error) {
      setError(error.message)
    } else {
      const items = data as Event[]
      setEvents(append ? (prev) => [...prev, ...items] : items)
      const loaded = from + items.length
      setHasMore(count != null ? loaded < count : items.length >= PAGE_SIZE)
      setTotal(count ?? loaded)
      pageRef.current += 1
    }
    setLoading(false)
    setLoadingMore(false)
    // filtersKey is the stable identity for `filters`; including the object
    // itself would refetch on every parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityId, filtersKey])

  useEffect(() => { fetch() }, [fetch])

  useEffect(() => {
    if (!communityId) return
    const channel = supabase
      .channel(`events-live-${communityId}-${crypto.randomUUID().slice(0, 8)}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "events", filter: `community_id=eq.${communityId}` }, () => { fetch() })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [communityId, fetch])

  const fetchNextPage = useCallback(() => fetch(true), [fetch])

  const createEvent = useCallback(async (data: EventFormData, userId: string) => {
    const startDate = new Date(data.start_date)
    if (!data.start_date || !startDate.getTime()) return "Start date is required"
    if (startDate < new Date()) return "Start date cannot be in the past"
    if (!data.end_date) return "End date is required"
    const endDate = new Date(data.end_date)
    if (!endDate.getTime() || endDate <= startDate) return "End date must be after start date"
    if (!data.category) return "Category is required"
    const parsedPrice = parseFloat(data.price || "0")
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) return "Price cannot be negative"

    const { data: createdEvent, error } = await supabase
      .from("events")
      .insert({
        community_id: communityId,
        title: data.title.trim(),
        description: data.description.trim() || null,
        image_url: data.image_url || null,
        video_url: data.video_url || null,
        category: data.category.trim() || null,
        start_date: new Date(data.start_date).toISOString(),
        end_date: data.end_date ? new Date(data.end_date).toISOString() : null,
        location: data.location.trim() || null,
        latitude: data.latitude ? parseFloat(data.latitude) : null,
        longitude: data.longitude ? parseFloat(data.longitude) : null,
        capacity: data.capacity ? parseInt(data.capacity) : null,
        price: Math.round(parsedPrice * 100),
        status: data.status,
        discussion_enabled: data.discussion_enabled,
        discussion_restricted: data.discussion_restricted,
        created_by: userId,
      })
      .select("id")
      .single()
    if (error) return error.message
    if (!createdEvent?.id) return "Event could not be created. Please try again."
    await fetch()
    return null
  }, [communityId, fetch])

  const updateEvent = useCallback(async (id: string, data: EventFormData) => {
    if (!data.start_date || !new Date(data.start_date).getTime()) return "Start date is required"
    if (!data.end_date) return "End date is required"
    const endDate = new Date(data.end_date)
    if (!endDate.getTime() || (data.start_date && endDate <= new Date(data.start_date))) {
      return "End date must be after start date"
    }
    if (!data.category) return "Category is required"

    // Prevent editing cancelled or closed events, and enforce capacity/status guards
    const { data: currentEvent } = await supabase
      .from("events")
      .select("status, start_date, end_date, booked_count")
      .eq("id", id)
      .maybeSingle()
    if (currentEvent && !canEditEvent(currentEvent)) {
      return isEventClosed(currentEvent)
        ? "Cannot edit an event that has already ended (closed)"
        : "Cannot edit a cancelled event"
    }

    if (data.capacity) {
      const parsedCap = parseInt(data.capacity)
      if (isNaN(parsedCap) || parsedCap <= 0) {
        return "Event capacity must be greater than zero"
      }
      if (currentEvent && parsedCap < (currentEvent.booked_count ?? 0)) {
        return `Cannot reduce event capacity (${parsedCap}) below currently booked attendees (${currentEvent.booked_count})`
      }
    }

    if (data.status === "draft" && currentEvent && (currentEvent.booked_count ?? 0) > 0) {
      return "Cannot revert event to draft when attendee registrations already exist"
    }
    const parsedPrice = parseFloat(data.price || "0")
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) return "Price cannot be negative"

    const { error } = await supabase.from("events").update({
      title: data.title.trim(),
      description: data.description.trim() || null,
      image_url: data.image_url || null,
      video_url: data.video_url || null,
      category: data.category.trim() || null,
      start_date: new Date(data.start_date).toISOString(),
      end_date: data.end_date ? new Date(data.end_date).toISOString() : null,
      location: data.location.trim() || null,
      latitude: data.latitude ? parseFloat(data.latitude) : null,
      longitude: data.longitude ? parseFloat(data.longitude) : null,
      capacity: data.capacity ? parseInt(data.capacity) : null,
      price: Math.round(parsedPrice * 100),
      status: data.status,
      discussion_enabled: data.discussion_enabled,
      discussion_restricted: data.discussion_restricted,
    }).eq("id", id)
    if (error) return error.message
    await fetch()
    return null
  }, [fetch])

  const cancelEvent = useCallback(async (id: string): Promise<string | null> => {
    // Prevent cancelling closed events
    const { data: currentEvent } = await supabase
      .from("events")
      .select("status, start_date, end_date")
      .eq("id", id)
      .maybeSingle()
    if (currentEvent && !canCancelEvent(currentEvent)) {
      return isEventClosed(currentEvent)
        ? "Cannot cancel an event that has already ended (closed)"
        : "Cannot cancel this event"
    }

    const { data, error } = await supabase.functions.invoke("cancel-event", {
      body: { event_id: id },
    })
    if (error) {
      let msg = error.message
      try {
        const body = await (error as { context?: Response }).context?.clone().json()
        if (body?.error) msg = body.error
      } catch {}
      return msg
    }
    if (data?.error) return data.error
    await fetch()
    return null
  }, [fetch])

  return { events, total, loading, loadingMore, hasMore, error, createEvent, updateEvent, cancelEvent, refresh: fetch, fetchNextPage }
}

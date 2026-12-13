export type EventPreset = "all" | "today" | "upcoming"

export interface EventFilters {
  preset: EventPreset
  search: string
  from: string
  to: string
}

export const DEFAULT_EVENT_FILTERS: EventFilters = {
  preset: "all",
  search: "",
  from: "",
  to: "",
}

export interface EventQueryFilters {
  searchPattern: string | null
  fromIso: string | null
  toIso: string | null
}

export function localDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

export function startOfDayIso(date: string): string {
  return new Date(`${date}T00:00:00`).toISOString()
}

export function endOfDayIso(date: string): string {
  return new Date(`${date}T23:59:59.999`).toISOString()
}

/** Escape PostgREST `ilike` wildcards in user input. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

export function buildEventQueryFilters(filters?: EventFilters): EventQueryFilters {
  if (!filters) return { searchPattern: null, fromIso: null, toIso: null }

  const search = filters.search.trim()
  const searchPattern = search ? `%${escapeLikePattern(search)}%` : null

  let from = filters.from
  let to = filters.to
  // Treat a reversed range as the same range, just the right way round.
  if (from && to && from > to) {
    ;[from, to] = [to, from]
  }

  if (filters.preset === "today") {
    const today = localDateString(new Date())
    from = today
    to = today
  } else if (filters.preset === "upcoming") {
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    from = localDateString(tomorrow)
    to = ""
  }

  return {
    searchPattern,
    fromIso: from ? startOfDayIso(from) : null,
    toIso: to ? endOfDayIso(to) : null,
  }
}

export function hasActiveFilters(filters: EventFilters): boolean {
  return (
    filters.preset !== "all" ||
    filters.search.trim().length > 0 ||
    Boolean(filters.from) ||
    Boolean(filters.to)
  )
}

export function datesReversed(filters: EventFilters): boolean {
  return Boolean(filters.from && filters.to && filters.from > filters.to)
}

export function formatEventDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

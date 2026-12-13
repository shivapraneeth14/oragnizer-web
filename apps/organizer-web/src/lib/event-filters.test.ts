import { describe, expect, it } from "vitest"
import {
  buildEventQueryFilters,
  datesReversed,
  DEFAULT_EVENT_FILTERS,
  endOfDayIso,
  escapeLikePattern,
  formatEventDate,
  hasActiveFilters,
  localDateString,
  startOfDayIso,
} from "./event-filters"

describe("buildEventQueryFilters", () => {
  it("returns no constraints for default or missing filters", () => {
    expect(buildEventQueryFilters()).toEqual({
      searchPattern: null,
      fromIso: null,
      toIso: null,
    })
    expect(buildEventQueryFilters(DEFAULT_EVENT_FILTERS)).toEqual({
      searchPattern: null,
      fromIso: null,
      toIso: null,
    })
  })

  it("applies a From-only date", () => {
    const q = buildEventQueryFilters({ ...DEFAULT_EVENT_FILTERS, from: "2026-09-18" })
    expect(q.fromIso).toBe(startOfDayIso("2026-09-18"))
    expect(q.toIso).toBeNull()
  })

  it("applies a To-only date", () => {
    const q = buildEventQueryFilters({ ...DEFAULT_EVENT_FILTERS, to: "2026-09-18" })
    expect(q.fromIso).toBeNull()
    expect(q.toIso).toBe(endOfDayIso("2026-09-18"))
  })

  it("swaps a reversed range", () => {
    const q = buildEventQueryFilters({
      ...DEFAULT_EVENT_FILTERS,
      from: "2026-10-02",
      to: "2026-09-18",
    })
    expect(q.fromIso).toBe(startOfDayIso("2026-09-18"))
    expect(q.toIso).toBe(endOfDayIso("2026-10-02"))
  })

  it("escapes ilike wildcards", () => {
    expect(escapeLikePattern("50%_off\\")).toBe("50\\%\\_off\\\\")
    expect(
      buildEventQueryFilters({ ...DEFAULT_EVENT_FILTERS, search: "100%" }).searchPattern,
    ).toBe("%100\\%%")
  })

  it("turns the today preset into a single-day range", () => {
    const today = localDateString(new Date())
    expect(buildEventQueryFilters({ ...DEFAULT_EVENT_FILTERS, preset: "today" })).toEqual({
      searchPattern: null,
      fromIso: startOfDayIso(today),
      toIso: endOfDayIso(today),
    })
  })

  it("turns the upcoming preset into a tomorrow-only lower bound", () => {
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    expect(buildEventQueryFilters({ ...DEFAULT_EVENT_FILTERS, preset: "upcoming" })).toEqual({
      searchPattern: null,
      fromIso: startOfDayIso(localDateString(tomorrow)),
      toIso: null,
    })
  })
})

describe("formatEventDate", () => {
  it("includes both the date and the time", () => {
    const formatted = formatEventDate("2026-09-18T12:00:00.000Z")
    expect(formatted).toMatch(/Sep 18, 2026/)
    expect(formatted).toMatch(/\d{1,2}:\d{2}/)
  })
})

describe("filter helpers", () => {
  it("detects active filters", () => {
    expect(hasActiveFilters(DEFAULT_EVENT_FILTERS)).toBe(false)
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, search: "x" })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, preset: "today" })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, from: "2026-09-18" })).toBe(true)
  })

  it("detects a reversed range", () => {
    expect(datesReversed({ ...DEFAULT_EVENT_FILTERS, from: "2026-09-18", to: "2026-10-02" })).toBe(false)
    expect(datesReversed({ ...DEFAULT_EVENT_FILTERS, from: "2026-10-02", to: "2026-09-18" })).toBe(true)
    expect(datesReversed({ ...DEFAULT_EVENT_FILTERS, from: "2026-09-18" })).toBe(false)
  })
})

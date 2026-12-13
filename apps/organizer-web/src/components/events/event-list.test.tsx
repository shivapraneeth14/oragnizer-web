import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import EventList from "./event-list"
import { DEFAULT_EVENT_FILTERS, formatEventDate } from "../../lib/event-filters"
import type { Event } from "shared"

function makeEvent(overrides: Partial<Event> = {}): Event {
  const start = new Date(Date.now() + 3 * 86_400_000)
  const end = new Date(Date.now() + 4 * 86_400_000)
  return {
    id: "event-1",
    community_id: "community-1",
    title: "Design Systems Meetup",
    description: null,
    image_url: null,
    video_url: null,
    category: "Technology",
    start_date: start.toISOString(),
    end_date: end.toISOString(),
    location: "Bengaluru",
    latitude: null,
    longitude: null,
    capacity: 50,
    price: 0,
    booked_count: 10,
    status: "published",
    created_by: "user-1",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    deleted_at: null,
    discussion_enabled: false,
    discussion_restricted: false,
    ...overrides,
  }
}

function renderList(props: Partial<ComponentProps<typeof EventList>> = {}) {
  const onFiltersChange = vi.fn()
  const event = makeEvent()
  render(
    <EventList
      events={[event]}
      loading={false}
      filters={DEFAULT_EVENT_FILTERS}
      onFiltersChange={onFiltersChange}
      total={1}
      onView={vi.fn()}
      onEdit={vi.fn()}
      onCancel={vi.fn()}
      onCreate={vi.fn()}
      {...props}
    />,
  )
  return { onFiltersChange, event }
}

describe("EventList", () => {
  it("shows the event date and time", () => {
    const { event } = renderList()
    expect(screen.getByText(formatEventDate(event.start_date))).toBeTruthy()
    expect(screen.getByText("1 event")).toBeTruthy()
  })

  it("applies a From-only date and switches the preset to all", () => {
    const { onFiltersChange } = renderList()
    fireEvent.change(screen.getByLabelText("From date"), {
      target: { value: "2026-09-18" },
    })
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      ...DEFAULT_EVENT_FILTERS,
      from: "2026-09-18",
      preset: "all",
    })
  })

  it("shows a clear button when only one date is set", () => {
    const { onFiltersChange } = renderList({
      filters: { ...DEFAULT_EVENT_FILTERS, from: "2026-09-18" },
    })
    fireEvent.click(screen.getByLabelText("Clear date range"))
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      ...DEFAULT_EVENT_FILTERS,
      from: "",
      to: "",
      preset: "all",
    })
  })

  it("does not show the clear button when no dates are set", () => {
    renderList()
    expect(screen.queryByLabelText("Clear date range")).toBeNull()
  })

  it("clears the date range when a preset chip is clicked", () => {
    const { onFiltersChange } = renderList({
      filters: {
        preset: "today",
        search: "",
        from: "2026-09-18",
        to: "2026-09-19",
      },
    })
    fireEvent.click(screen.getByRole("button", { name: "All" }))
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      preset: "all",
      search: "",
      from: "",
      to: "",
    })
  })

  it("warns when the From date is after the To date", () => {
    renderList({
      filters: { ...DEFAULT_EVENT_FILTERS, from: "2026-10-02", to: "2026-09-18" },
    })
    expect(screen.getByText(/From date is after To date/)).toBeTruthy()
  })

  it("gives the row actions accessible names", () => {
    renderList()
    expect(screen.getByLabelText("Copy share link")).toBeTruthy()
    expect(screen.getByLabelText("Edit Design Systems Meetup")).toBeTruthy()
    expect(screen.getByLabelText("Cancel Design Systems Meetup")).toBeTruthy()
  })

  it("uses a phrasing-only title button inside the card", () => {
    renderList()
    const title = screen.getByLabelText("View Design Systems Meetup")
    expect(title.querySelector("div, p, h4")).toBeNull()
  })

  it("offers a clear-filters action when nothing matches", () => {
    const { onFiltersChange } = renderList({
      events: [],
      total: 0,
      filters: { ...DEFAULT_EVENT_FILTERS, search: "zzz" },
    })
    expect(screen.getByText("No events match these filters.")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    expect(onFiltersChange).toHaveBeenCalledWith(DEFAULT_EVENT_FILTERS)
  })
})

import { formatRupees } from "../../lib/format-money"
import { useState } from "react"
import { copyText } from "../../lib/clipboard"
import { cloudinaryImageUrl } from "../../lib/cloudinary"
import { shareBase } from "../../lib/share"
import {
  canEditEvent,
  canCancelEvent,
  getEventDisplayStatus,
  getEventStatusLabel,
  eventStatusColors,
} from "../../lib/event-lifecycle"
import {
  DEFAULT_EVENT_FILTERS,
  datesReversed,
  formatEventDate,
  hasActiveFilters,
  type EventFilters,
} from "../../lib/event-filters"
import type { Event } from "shared"
import { useOptionalAccess } from "../../access-context"

interface Props {
  events: Event[]
  loading: boolean
  loadingMore?: boolean
  hasMore?: boolean
  error?: string | null
  filters: EventFilters
  onFiltersChange: (filters: EventFilters) => void
  total?: number
  searching?: boolean
  onLoadMore?: () => void
  onView: (event: Event) => void
  onEdit: (event: Event) => void
  onCancel: (id: string) => void
  onCreate: () => void
  onRetry?: () => void
}

const chipBase = "cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors"

export default function EventList({
  events,
  loading,
  loadingMore,
  hasMore,
  error,
  filters,
  onFiltersChange,
  total,
  searching,
  onLoadMore,
  onView,
  onEdit,
  onCancel,
  onCreate,
  onRetry,
}: Props) {
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const access = useOptionalAccess()
  const canCreate = access ? access.can("events.create") : true
  const canEdit = access ? access.can("events.edit") : true
  const canCancel = access ? access.can("events.cancel") : true

  const update = (patch: Partial<EventFilters>) => onFiltersChange({ ...filters, ...patch })
  const reversed = datesReversed(filters)
  const active = hasActiveFilters(filters)
  const count = total ?? events.length
  const isAll = filters.preset === "all" && !filters.from && !filters.to

  const clearDates = () => update({ from: "", to: "", preset: "all" })
  const clearAll = () => onFiltersChange(DEFAULT_EVENT_FILTERS)

  return (
    <div>
      {/* Filters + Create */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => update({ preset: "all", from: "", to: "" })}
            className={`${chipBase} ${isAll ? "bg-cluvo-primary text-white" : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"}`}
          >
            All
          </button>
          <button
            type="button"
            onClick={() => update({ preset: "today", from: "", to: "" })}
            className={`${chipBase} ${filters.preset === "today" ? "bg-cluvo-primary text-white" : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"}`}
          >
            Today
          </button>
          <button
            type="button"
            onClick={() => update({ preset: "upcoming", from: "", to: "" })}
            className={`${chipBase} ${filters.preset === "upcoming" ? "bg-cluvo-primary text-white" : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"}`}
          >
            Upcoming
          </button>

          <span className="mx-1 text-neutral-300">|</span>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="events-from-date" className="text-xs text-neutral-500">From</label>
            <input
              id="events-from-date"
              type="date"
              value={filters.from}
              onChange={(e) => update({ from: e.target.value, preset: "all" })}
              aria-label="From date"
              className="rounded-lg border border-neutral-300 px-2 py-1.5 text-xs focus:border-cluvo-primary focus:outline-none"
            />
            <label htmlFor="events-to-date" className="text-xs text-neutral-500">To</label>
            <input
              id="events-to-date"
              type="date"
              value={filters.to}
              onChange={(e) => update({ to: e.target.value, preset: "all" })}
              aria-label="To date"
              className="rounded-lg border border-neutral-300 px-2 py-1.5 text-xs focus:border-cluvo-primary focus:outline-none"
            />
            {(filters.from || filters.to) && (
              <button
                type="button"
                onClick={clearDates}
                className="rounded p-0.5 text-neutral-400 hover:text-red-500"
                title="Clear date range"
                aria-label="Clear date range"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>

          <div className="relative min-w-[160px] max-w-xs flex-1">
            <svg className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
            <input
              type="text"
              value={filters.search}
              onChange={(e) => update({ search: e.target.value })}
              placeholder="Search events..."
              aria-label="Search events"
              className="w-full rounded-lg border border-neutral-300 py-2 pl-9 pr-3 text-sm focus:border-cluvo-primary focus:outline-none"
            />
          </div>
        </div>

        {canCreate && (
          <button
            type="button"
            onClick={onCreate}
            className="flex items-center gap-1.5 rounded-lg bg-cluvo-primary px-4 py-2 text-sm font-medium text-white hover:bg-cluvo-primary-dark"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
            Create Event
          </button>
        )}
      </div>

      {reversed && (
        <p className="mb-3 text-xs text-amber-700">
          From date is after To date — showing that range in reverse.
        </p>
      )}

      <p className="mb-4 text-sm text-neutral-500" aria-live="polite">
        {searching ? "Searching..." : `${count} event${count !== 1 ? "s" : ""}`}
      </p>

      {error && !loading ? (
        <div className="rounded-xl border border-red-200 bg-red-50 py-12 text-center">
          <svg className="mx-auto h-10 w-10 text-red-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z" />
          </svg>
          <p className="mt-3 text-sm text-red-600">{error}</p>
          {onRetry && (
            <button type="button" onClick={onRetry} className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700">
              Retry
            </button>
          )}
        </div>
      ) : loading ? (
        <div className="flex justify-center py-16">
          <svg className="h-6 w-6 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      ) : events.length === 0 ? (
        <div className="chigzo-card flex flex-col items-center justify-center px-6 py-16 text-center">
          <span className="chigzo-icon-tile">
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
            </svg>
          </span>
          <p className="mt-4 text-[13px] text-neutral-500">
            {active ? "No events match these filters." : "No events yet."}
          </p>
          {active && (
            <button
              type="button"
              onClick={clearAll}
              className="mt-3 text-xs font-semibold text-cluvo-secondary underline hover:text-cluvo-primary"
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {events.map((event) => (
            <div key={event.id} className="chigzo-card relative flex flex-col gap-2 p-4 transition hover:border-neutral-300 sm:flex-row sm:items-start sm:gap-4">
              <div className="flex w-full min-w-0 flex-1 items-start gap-3 sm:gap-4">
                <div className="flex h-14 w-20 shrink-0 items-center sm:h-16 sm:w-24 justify-center overflow-hidden rounded-lg bg-neutral-100">
                  {event.image_url ? (
                    <img
                      src={cloudinaryImageUrl(event.image_url, { width: 240, height: 160, crop: "fill" })}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <svg className="h-6 w-6 text-neutral-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-col-reverse items-start gap-1 sm:flex-row sm:justify-between sm:gap-2">
                    <div className="w-full min-w-0 sm:w-auto">
                      <h4 className="break-words text-sm font-semibold text-neutral-900">
                        <button
                          type="button"
                          onClick={() => onView(event)}
                          aria-label={`View ${event.title}`}
                          className="chigzo-stretch-link text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary focus-visible:ring-offset-2"
                        >
                          {event.title}
                        </button>
                      </h4>
                      <p className="mt-0.5 text-xs text-neutral-500">{formatEventDate(event.start_date)}</p>
                    </div>
                    {(() => {
                      const displayStatus = getEventDisplayStatus(event)
                      return (
                        <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${eventStatusColors[displayStatus]}`}>
                          {getEventStatusLabel(displayStatus)}
                        </span>
                      )
                    })()}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-500">
                    {event.location && (
                      <span className="flex items-center gap-1">
                        <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
                        </svg>
                        {event.location}
                      </span>
                    )}
                    {event.capacity && (
                      <span>{event.booked_count || 0} / {event.capacity}</span>
                    )}
                    {event.price > 0 ? (
                      <span className="font-medium text-neutral-700">{formatRupees(event.price)}</span>
                    ) : (
                      <span className="text-green-600">Free</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="relative z-10 flex shrink-0 gap-1 self-end sm:self-auto">
                <button
                  type="button"
                  onClick={async (e) => {
                    e.stopPropagation()
                    const url = `${shareBase()}events/${event.id}`
                    const ok = await copyText(url)
                    if (!ok) return
                    setCopiedId(event.id)
                    setTimeout(() => setCopiedId(null), 2000)
                  }}
                  className={`rounded-lg p-1.5 hover:bg-neutral-100 ${
                    copiedId === event.id ? "text-green-600" : "text-neutral-400 hover:text-cluvo-primary"
                  }`}
                  title={copiedId === event.id ? "Copied!" : "Copy share link"}
                  aria-label={copiedId === event.id ? "Share link copied" : "Copy share link"}
                >
                  {copiedId === event.id ? (
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  ) : (
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z" />
                    </svg>
                  )}
                </button>
                {canEdit && (access ? access.can("events.edit", event.id) : true) && canEditEvent(event) && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onEdit(event) }}
                    className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-cluvo-primary"
                    title="Edit"
                    aria-label={`Edit ${event.title}`}
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                    </svg>
                  </button>
                )}
                {canCancel && (access ? access.can("events.cancel", event.id) : true) && canCancelEvent(event) && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onCancel(event.id) }}
                    className="rounded-lg p-1.5 text-neutral-400 hover:bg-red-50 hover:text-red-500"
                    title="Cancel event"
                    aria-label={`Cancel ${event.title}`}
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          ))}
          {hasMore && events.length > 0 && (
            <div className="pt-2 text-center">
              <button
                type="button"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="rounded-lg border border-neutral-300 px-6 py-2 text-sm text-neutral-600 hover:border-cluvo-primary hover:bg-neutral-100 hover:text-cluvo-primary disabled:opacity-50 transition-colors"
              >
                {loadingMore ? "Loading..." : "Load More"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

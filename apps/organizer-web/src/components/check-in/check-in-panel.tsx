import { useCallback, useEffect, useRef, useState } from "react"
import StatsCards from "./stats-cards"
import ScanResultOverlay, { type ScanResult } from "./scan-result"
import ScanModal from "./scan-modal"
import {
  AccessApiError,
  fetchCheckInEvents,
  fetchCheckInRecords,
  lookupCheckInAttendees,
  submitCheckIn,
  type CheckInAttendee,
  type CheckInEventData,
} from "../../lib/access-api"
import { formatTime } from "../../lib/access"
import { downloadGuestList } from "../../lib/guest-list"

interface Props {
  communityId: string
  canScan: boolean
  canView: boolean
}

export default function CheckInPanel({ communityId, canScan, canView }: Props) {
  const [events, setEvents] = useState<CheckInEventData[]>([])
  const [eventsLoading, setEventsLoading] = useState(true)
  const [eventsError, setEventsError] = useState<string | null>(null)
  const [selectedEventId, setSelectedEventId] = useState<string>("")

  const [records, setRecords] = useState<CheckInAttendee[]>([])
  const [recordTotals, setRecordTotals] = useState({ total: 0, checkedIn: 0, matches: 0 })
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [recordsError, setRecordsError] = useState<string | null>(null)
  const [recordSearch, setRecordSearch] = useState("")
  const [recordQuery, setRecordQuery] = useState("")

  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)

  const [scanOpen, setScanOpen] = useState(false)
  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [scanning, setScanning] = useState(false)

  const [lookupQuery, setLookupQuery] = useState("")
  const [lookupResults, setLookupResults] = useState<CheckInAttendee[]>([])
  const [lookupMatches, setLookupMatches] = useState(0)
  const [lookupLoading, setLookupLoading] = useState(false)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [lookupSearched, setLookupSearched] = useState(false)
  const recordRequestRef = useRef(0)

  const loadEvents = useCallback(async () => {
    setEventsLoading(true)
    setEventsError(null)
    try {
      const data = await fetchCheckInEvents(communityId)
      setEvents(data)
      setSelectedEventId((prev) => (prev && data.some((e) => e.id === prev) ? prev : ""))
    } catch (err) {
      setEventsError(err instanceof AccessApiError ? err.message : "Could not load events. Try again.")
    } finally {
      setEventsLoading(false)
    }
  }, [communityId])

  useEffect(() => {
    void loadEvents()
  }, [loadEvents])

  // Count refresh after a scan: keeps the screen and the camera open.
  const refreshEvents = useCallback(async () => {
    try {
      setEvents(await fetchCheckInEvents(communityId))
    } catch {
      // The previous counts stay visible; the next scan refreshes them.
    }
  }, [communityId])

  // Filter on the server: the door list can be longer than one page.
  useEffect(() => {
    const id = window.setTimeout(() => setRecordQuery(recordSearch.trim()), 300)
    return () => window.clearTimeout(id)
  }, [recordSearch])

  const loadRecords = useCallback(async (offset = 0) => {
    const requestId = ++recordRequestRef.current
    setRecordsLoading(true)
    setRecordsError(null)
    try {
      const page = await fetchCheckInRecords(communityId, {
        eventId: selectedEventId || undefined, query: recordQuery || undefined, offset,
      })
      if (requestId !== recordRequestRef.current) return
      setRecords((prev) => {
        if (offset === 0) return page.rows
        const seen = new Set(prev.map((r) => r.id))
        return [...prev, ...page.rows.filter((r) => !seen.has(r.id))]
      })
      setRecordTotals({ total: page.total, checkedIn: page.checked_in, matches: page.matches })
    } catch (err) {
      if (requestId !== recordRequestRef.current) return
      setRecordsError(err instanceof AccessApiError ? err.message : "Could not load check-in records. Try again.")
    } finally {
      if (requestId === recordRequestRef.current) setRecordsLoading(false)
    }
  }, [communityId, selectedEventId, recordQuery])

  useEffect(() => {
    if (!canView) return
    void loadRecords()
    return () => { recordRequestRef.current += 1 }
  }, [canView, loadRecords])

  const selectedEvent = events.find((e) => e.id === selectedEventId) ?? null
  const canScanSelected = canScan && (!selectedEventId || Boolean(selectedEvent?.can_scan))
  const canScanAny = events.some((e) => e.can_scan)
  const stats = selectedEvent
    ? { total: selectedEvent.total, checkedIn: selectedEvent.checked_in }
    : { total: events.reduce((s, e) => s + e.total, 0), checkedIn: events.reduce((s, e) => s + e.checked_in, 0) }

  // A guest list is always for one event.
  const listEvent = selectedEvent ?? (events.length === 1 ? events[0] : null)
  const runDownload = async () => {
    if (!listEvent) return
    setDownloading(true)
    setDownloadError(null)
    try {
      await downloadGuestList(communityId, listEvent)
    } catch (err) {
      setDownloadError(err instanceof Error && err.message ? err.message : "Could not download the guest list. Try again.")
    } finally {
      setDownloading(false)
    }
  }

  const runLookup = useCallback(async () => {
    const q = lookupQuery.trim()
    if (!q) return
    setLookupLoading(true)
    setLookupError(null)
    try {
      const page = await lookupCheckInAttendees(communityId, q, selectedEventId || undefined)
      setLookupResults(page.rows)
      setLookupMatches(page.matches)
      setLookupSearched(true)
    } catch (err) {
      setLookupError(err instanceof AccessApiError ? err.message : "Could not search registrations. Try again.")
    } finally {
      setLookupLoading(false)
    }
  }, [communityId, selectedEventId, lookupQuery])

  const handleCheckIn = useCallback(async (ticket: { qrCode: string } | { registrationId: string }) => {
    setScanning(true)
    try {
      const res = await submitCheckIn(communityId, ticket, selectedEventId || undefined)
      setScanResult({ ...res, attendee_name: res.attendee_name ?? undefined, event_title: res.event_title ?? undefined })
      if (canView) void loadRecords()
      if (lookupSearched) void runLookup()
    } catch (err) {
      const known = err instanceof AccessApiError
      setScanResult({
        success: false,
        message: known ? err.message : "Check-in failed. Try again.",
        retry: !known || err.status === 0 || err.status >= 500,
      })
    } finally {
      setScanning(false)
      void refreshEvents()
    }
  }, [communityId, selectedEventId, canView, loadRecords, lookupSearched, runLookup, refreshEvents])

  if (eventsLoading) {
    return (
      <div className="chigzo-card p-8 text-center" aria-busy="true">
        <div className="animate-pulse text-sm text-neutral-500">Loading your check-in access…</div>
      </div>
    )
  }

  if (eventsError) {
    return (
      <div role="alert" className="chigzo-card p-6 text-center">
        <p className="text-sm text-red-600">{eventsError}</p>
        <button type="button" onClick={() => void loadEvents()} className="chigzo-btn chigzo-btn-primary mt-4">
          Try again
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          {events.length > 1 ? (
            <>
              <label htmlFor="restricted-event-select" className="mb-1 block text-xs font-semibold text-neutral-600">
                Event
              </label>
              <select
                id="restricted-event-select"
                value={selectedEventId}
                onChange={(e) => { setSelectedEventId(e.target.value); setLookupResults([]); setLookupSearched(false) }}
                className="chigzo-input w-full sm:w-auto"
              >
                <option value="">All events ({events.reduce((n, e) => n + e.checked_in, 0)}/{events.reduce((n, e) => n + e.total, 0)})</option>
                {events.map((e) => (
                  <option key={e.id} value={e.id}>{e.title} ({e.checked_in}/{e.total})</option>
                ))}
              </select>
            </>
          ) : (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-neutral-400">Event</p>
              <p className="truncate text-sm font-semibold text-neutral-800">{events[0]?.title ?? "No eligible events"}</p>
            </div>
          )}
        </div>

        {canScan && (
          <button
            type="button"
            onClick={() => setScanOpen(true)}
            disabled={!canScanAny || !canScanSelected}
            className="chigzo-btn chigzo-btn-primary flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z" />
            </svg>
            Scan
            {scanning && <span className="animate-pulse">…</span>}
          </button>
        )}
      </div>

      {!canScanAny && canScan && (
        <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Scanning isn't available for the selected event.
        </p>
      )}

      <StatsCards total={stats.total} checkedIn={stats.checkedIn} loading={false} />

      {canScan && canScanAny && (
        <div className="chigzo-card p-4">
          <h3 className="mb-3 text-sm font-semibold text-neutral-700">Manual Lookup</h3>
          <div className="mb-3 flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={lookupQuery}
              onChange={(e) => setLookupQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void runLookup() }}
              placeholder="Search by name or booking ID..."
              className="chigzo-input min-w-0 flex-1"
            />
            <button
              type="button"
              onClick={() => void runLookup()}
              disabled={lookupLoading || !lookupQuery.trim()}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {lookupLoading ? "Searching..." : "Search"}
            </button>
          </div>
          {lookupError && <p role="alert" className="mb-2 text-xs text-red-600">{lookupError}</p>}
          {lookupSearched && !lookupLoading && !lookupError && lookupResults.length === 0 && (
            <p className="py-3 text-center text-sm text-neutral-500">No registrations found</p>
          )}
          {lookupResults.length > 0 && (
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {lookupResults.map((r) => {
                return (
                  <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-neutral-100 bg-neutral-50 p-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-neutral-800">{r.attendee_name}</p>
                      {r.email && <p className="truncate text-xs text-neutral-500">{r.email}</p>}
                      <p className="truncate text-xs text-neutral-500">#{r.id.split("-")[0]}{selectedEventId ? "" : ` · ${r.event_title}`}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCheckIn({ registrationId: r.id })}
                      disabled={r.status === "attended" || scanning}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {r.status === "attended" ? "Checked In" : "Check In"}
                    </button>
                  </div>
                )
              })}
              {lookupMatches > lookupResults.length && (
                <p className="py-1 text-center text-xs text-neutral-500">
                  Showing {lookupResults.length} of {lookupMatches}. Type more of the name or booking ID to narrow it down.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {canView && (
        <div className="chigzo-card overflow-hidden">
          <div className="border-b border-neutral-100 p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-700">
                Check-in Records ({recordTotals.checkedIn}/{recordTotals.total})
              </h3>
              <button
                type="button"
                onClick={() => void loadRecords()}
                disabled={recordsLoading}
                className="text-xs font-medium text-cluvo-primary hover:underline disabled:opacity-50"
              >
                {recordsLoading ? "Loading…" : "Refresh"}
              </button>
            </div>
            <div className="mb-3">
              <button
                type="button"
                onClick={() => void runDownload()}
                disabled={!listEvent?.can_view || downloading}
                className="chigzo-btn chigzo-btn-outline w-full sm:w-auto"
              >
                {downloading ? "Preparing…" : "Download guest list"}
              </button>
              {!listEvent && events.length > 1 && (
                <p className="mt-1 text-xs text-neutral-500">Choose one event above to download its guest list.</p>
              )}
              {downloadError && <p role="alert" className="mt-1 text-xs text-red-600">{downloadError}</p>}
            </div>
            <input
              type="text"
              value={recordSearch}
              onChange={(e) => setRecordSearch(e.target.value)}
              placeholder="Filter by name, event, or ID..."
              className="chigzo-input w-full"
            />
          </div>
          {recordsError && (
            <div role="alert" className="p-6 text-center">
              <p className="text-sm text-red-600">{recordsError}</p>
              <button type="button" onClick={() => void loadRecords()} className="chigzo-btn chigzo-btn-primary mt-3">
                Try again
              </button>
            </div>
          )}
          {!recordsError && recordsLoading && records.length === 0 && (
            <div className="animate-pulse p-8 text-center text-sm text-neutral-500">Loading records…</div>
          )}
          {!recordsError && !recordsLoading && records.length === 0 && (
            <div className="p-8 text-center text-sm text-neutral-500">
              {recordTotals.total === 0 ? "No registrations yet" : "No matches found"}
            </div>
          )}
          {!recordsError && records.length > 0 && (
            <div className="max-h-96 divide-y divide-neutral-100 overflow-y-auto">
              {records.map((r) => (
                <div key={r.id} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-neutral-50">
                  <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-sm ${
                    r.status === "attended" ? "bg-green-100 text-green-600" : "bg-neutral-100 text-neutral-500"
                  }`}>
                    {r.status === "attended" ? "✓" : "○"}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-neutral-800">{r.attendee_name}</p>
                    <p className="truncate text-xs text-neutral-500">{r.event_title}</p>
                  </div>
                  <div className="flex-shrink-0 text-right">
                    {r.checked_in_at ? (
                      <p className="text-xs font-medium text-green-600">{formatTime(r.checked_in_at)}</p>
                    ) : (
                      <p className="text-xs text-neutral-500">Not checked in</p>
                    )}
                  </div>
                </div>
              ))}
              {recordTotals.matches > records.length && (
                <div className="p-3 text-center">
                  <button
                    type="button"
                    onClick={() => void loadRecords(records.length)}
                    disabled={recordsLoading}
                    className="text-xs font-medium text-cluvo-primary hover:underline disabled:opacity-50"
                  >
                    {recordsLoading ? "Loading…" : `Load more (${records.length} of ${recordTotals.matches})`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {scanOpen && (
        <ScanModal
          open
          onClose={() => setScanOpen(false)}
          onScan={(code) => handleCheckIn({ qrCode: code })}
          result={scanResult}
          onDismissResult={() => setScanResult(null)}
        />
      )}
      {!scanOpen && <ScanResultOverlay result={scanResult} onDismiss={() => setScanResult(null)} />}
    </div>
  )
}

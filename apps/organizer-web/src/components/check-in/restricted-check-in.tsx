import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { supabase } from "../../supabase"
import { env } from "../../config"
import StatsCards from "./stats-cards"
import ScanResultOverlay, { type ScanResult } from "./scan-result"
import ScanModal from "./scan-modal"
import {
  AccessApiError,
  fetchCheckInEvents,
  fetchCheckInRecords,
  lookupCheckInAttendees,
  type CheckInEventData,
  type CheckInLookupResult,
  type CheckInRecordData,
} from "../../lib/access-api"
import { formatTime } from "../../lib/access"

interface Props {
  communityId: string
  canScan: boolean
  canView: boolean
}

export default function RestrictedCheckIn({ communityId, canScan, canView }: Props) {
  const [events, setEvents] = useState<CheckInEventData[]>([])
  const [eventsLoading, setEventsLoading] = useState(true)
  const [eventsError, setEventsError] = useState<string | null>(null)
  const [selectedEventId, setSelectedEventId] = useState<string>("")

  const [records, setRecords] = useState<CheckInRecordData[]>([])
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [recordsError, setRecordsError] = useState<string | null>(null)
  const [recordSearch, setRecordSearch] = useState("")

  const [scanOpen, setScanOpen] = useState(false)
  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [scanning, setScanning] = useState(false)

  const [lookupQuery, setLookupQuery] = useState("")
  const [lookupResults, setLookupResults] = useState<CheckInLookupResult[]>([])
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

  const loadRecords = useCallback(async () => {
    const requestId = ++recordRequestRef.current
    setRecordsLoading(true)
    setRecordsError(null)
    try {
      const data = await fetchCheckInRecords(communityId, selectedEventId || undefined)
      if (requestId !== recordRequestRef.current) return
      setRecords(data)
    } catch (err) {
      if (requestId !== recordRequestRef.current) return
      setRecordsError(err instanceof AccessApiError ? err.message : "Could not load check-in records. Try again.")
    } finally {
      if (requestId === recordRequestRef.current) setRecordsLoading(false)
    }
  }, [communityId, selectedEventId])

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

  const handleScan = useCallback(async (qrCode: string) => {
    setScanning(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) {
        setScanResult({ success: false, message: "Your session expired. Please sign in again." })
        return
      }
      const res = await fetch(`${env.supabaseUrl}/functions/v1/check-in`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${session.access_token}`,
          "apikey": env.supabaseAnonKey,
        },
        body: JSON.stringify({
          qr_code: qrCode,
          event_id: selectedEventId || undefined,
          community_id: communityId,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setScanResult({ success: false, message: data.error || "Check-in failed. Try again." })
        if (res.status === 403) {
          try { window.dispatchEvent(new Event("clvo:access-changed")) } catch { /* ignore */ }
          void loadEvents()
        }
      } else {
        setScanResult({
          success: data.success,
          message: data.message,
          attendee_name: data.attendee_name,
          event_title: data.event_title,
          already_checked_in: data.already_checked_in,
        })
        void loadEvents()
        if (canView) void loadRecords()
        if (lookupSearched) {
          void runLookup()
        }
      }
    } catch {
      setScanResult({ success: false, message: "Network error — check connection and try again" })
    } finally {
      setScanning(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityId, selectedEventId, canView, loadEvents, loadRecords, lookupSearched, lookupQuery])

  const runLookup = useCallback(async () => {
    const q = lookupQuery.trim()
    if (!q) return
    setLookupLoading(true)
    setLookupError(null)
    try {
      const res = await lookupCheckInAttendees(communityId, q, selectedEventId || undefined)
      setLookupResults(res)
      setLookupSearched(true)
    } catch (err) {
      setLookupError(err instanceof AccessApiError ? err.message : "Could not search registrations. Try again.")
    } finally {
      setLookupLoading(false)
    }
  }, [communityId, selectedEventId, lookupQuery])

  const filteredRecords = useMemo(() => {
    if (!recordSearch.trim()) return records
    const q = recordSearch.toLowerCase()
    return records.filter((r) =>
      r.attendee_name.toLowerCase().includes(q)
      || r.event_title.toLowerCase().includes(q)
      || r.id.toLowerCase().includes(q),
    )
  }, [records, recordSearch])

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
                <option value="">All assigned events</option>
                {events.map((e) => (
                  <option key={e.id} value={e.id}>{e.title} ({e.checked_in}/{e.total})</option>
                ))}
              </select>
            </>
          ) : (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-neutral-400">Assigned event</p>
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
              placeholder="Search by name, email, or booking ID..."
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
                const name = [r.profiles?.first_name, r.profiles?.last_name].filter(Boolean).join(" ") || r.profiles?.username || "Unknown"
                return (
                  <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-neutral-100 bg-neutral-50 p-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-neutral-800">{name}</p>
                      {r.profiles?.email && <p className="truncate text-xs text-neutral-500">{r.profiles.email}</p>}
                      <p className="text-xs text-neutral-500">#{r.id.split("-")[0]}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => { if (r.qr_code) void handleScan(r.qr_code) }}
                      disabled={!r.qr_code || r.status === "attended" || scanning}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {r.status === "attended" ? "Checked In" : "Check In"}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {canView && (
        <div className="chigzo-card overflow-hidden">
          <div className="border-b border-neutral-100 p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-neutral-700">
                Check-in Records ({records.filter((r) => r.status === "attended").length}/{records.length})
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
          {!recordsError && !recordsLoading && filteredRecords.length === 0 && (
            <div className="p-8 text-center text-sm text-neutral-500">
              {records.length === 0 ? "No check-in records yet" : "No matches found"}
            </div>
          )}
          {!recordsError && filteredRecords.length > 0 && (
            <div className="max-h-96 divide-y divide-neutral-100 overflow-y-auto">
              {filteredRecords.map((r) => (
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
            </div>
          )}
        </div>
      )}

      {scanOpen && (
        <ScanModal open onClose={() => setScanOpen(false)} onScan={(code) => void handleScan(code)} />
      )}
      <ScanResultOverlay result={scanResult} onDismiss={() => setScanResult(null)} />
    </div>
  )
}

import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { supabase } from "../supabase"
import type { Event } from "shared"

const PAGE_SIZE = 100

interface PendingRequest {
  id: string
  event_id: string
  created_at: string
  events: { title: string } | null
}

export default function EventsPage() {
  const [events, setEvents] = useState<(Event & { community_name?: string })[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [total, setTotal] = useState(0)
  const [requests, setRequests] = useState<PendingRequest[]>([])

  const load = useCallback(async (offset: number) => {
    setLoading(true)
    const { data, error: err, count } = await supabase
      .from("events")
      .select("*, communities!inner(name)", { count: "exact" })
      .order("start_date", { ascending: false })
      .order("id")
      .range(offset, offset + PAGE_SIZE - 1)
    setLoading(false)
    if (err) return setError("Events could not be loaded. Please try again.")
    setError(null)
    setTotal(count ?? 0)
    const rows = (data ?? []).map((e: any) => ({ ...e, community_name: e.communities?.name }))
    setEvents((prev) => offset === 0 ? rows : [...prev, ...rows.filter((r) => !prev.some((p) => p.id === r.id))])
  }, [])

  useEffect(() => {
    void load(0)
    supabase
      .from("event_cancellation_requests")
      .select("id, event_id, created_at, events(title)")
      .eq("status", "pending")
      .order("created_at")
      .then(({ data, error: err }) => {
        if (err) setError("Pending cancellation requests could not be loaded. Please try again.")
        else setRequests((data ?? []) as unknown as PendingRequest[])
      })
  }, [load])

  if (loading && events.length === 0) {
    return (
      <div className="flex items-center justify-center py-20">
        <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  return (
    <div>
      <h3 className="text-xl font-semibold text-neutral-900">All Events</h3>
      <p className="mt-2 text-sm text-neutral-500">Browse all events across every community.</p>

      {error && <p role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-600">{error}</p>}

      {requests.length > 0 && (
        <section aria-label="Cancellation requests" className="mt-6 rounded-xl border border-amber-300 bg-amber-50 p-4">
          <h4 className="text-sm font-semibold text-neutral-900">Waiting for your decision ({requests.length})</h4>
          <ul className="mt-2 space-y-1 text-sm">
            {requests.map((r) => (
              <li key={r.id} className="flex flex-wrap justify-between gap-2">
                <Link to={`/events/${r.event_id}`} className="font-medium text-cluvo-primary hover:underline">{r.events?.title ?? "Event"}</Link>
                <span className="text-xs text-neutral-500">Cancellation requested {new Date(r.created_at).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {events.length === 0 ? error ? null : (
        <div className="mt-8 rounded-xl border border-neutral-200 bg-white p-8 text-center">
          <p className="text-sm text-neutral-500">No events yet.</p>
        </div>
      ) : (
        <>
          <div className="mt-6 space-y-3 md:hidden">
            {events.map((e) => (
              <Link key={e.id} to={`/events/${e.id}`} className="block rounded-xl border border-neutral-200 bg-white p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-cluvo-primary">{e.title}</span>
                  <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    e.status === "published" ? "bg-green-100 text-green-700" :
                    e.status === "cancelled" ? "bg-red-100 text-red-700" :
                    e.status === "completed" ? "bg-blue-100 text-blue-700" :
                    "bg-yellow-100 text-yellow-700"
                  }`}>{e.status}</span>
                </div>
                <dl className="mt-3 space-y-1 text-xs text-neutral-500">
                  <div className="flex justify-between gap-3">
                    <dt>Community</dt>
                    <dd className="truncate text-neutral-700">{e.community_name || "—"}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Date</dt>
                    <dd className="text-neutral-700">{new Date(e.start_date).toLocaleDateString()}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Capacity</dt>
                    <dd className="text-neutral-700">{e.capacity}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Booked</dt>
                    <dd className="text-neutral-700">{e.booked_count}</dd>
                  </div>
                </dl>
              </Link>
            ))}
          </div>

          <div className="mt-6 hidden overflow-x-auto rounded-xl border border-neutral-200 bg-white md:block">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200 bg-neutral-50">
                  <th className="px-4 py-3 font-medium text-neutral-600">Title</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Community</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Date</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Status</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Capacity</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Booked</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id} className="border-b border-neutral-100 transition-colors hover:bg-neutral-50">
                    <td className="px-4 py-3">
                      <Link to={`/events/${e.id}`} className="font-medium text-cluvo-primary hover:text-cluvo-primary-dark">
                        {e.title}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-neutral-600">{e.community_name || "—"}</td>
                    <td className="px-4 py-3 text-neutral-600">{new Date(e.start_date).toLocaleDateString()}</td>
                    <td className="px-4 py-3">
                      <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        e.status === "published" ? "bg-green-100 text-green-700" :
                        e.status === "cancelled" ? "bg-red-100 text-red-700" :
                        e.status === "completed" ? "bg-blue-100 text-blue-700" :
                        "bg-yellow-100 text-yellow-700"
                      }`}>{e.status}</span>
                    </td>
                    <td className="px-4 py-3 text-neutral-600">{e.capacity}</td>
                    <td className="px-4 py-3 text-neutral-600">{e.booked_count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {events.length < total && (
            <div className="mt-4 text-center text-xs text-neutral-500">
              Showing {events.length} of {total}
              <button type="button" disabled={loading} onClick={() => void load(events.length)} className="ml-3 rounded-lg border border-neutral-200 px-3 py-1.5 font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50">
                {loading ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

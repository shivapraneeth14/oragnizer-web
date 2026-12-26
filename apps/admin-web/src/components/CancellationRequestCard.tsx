import { useCallback, useEffect, useState } from "react"
import { supabase } from "../supabase"

interface CancellationRequest {
  id: string
  reason: string | null
  status: "pending" | "approved" | "rejected" | "lapsed"
  created_at: string
  decided_at: string | null
  decision_note: string | null
}

/** An organizer's request to cancel an event, and the admin's decision on it. */
export default function CancellationRequestCard({ eventId, onDecided }: { eventId: string; onDecided: () => void }) {
  const [request, setRequest] = useState<CancellationRequest | null>(null)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const { data, error: err } = await supabase
      .from("event_cancellation_requests")
      .select("id, reason, status, created_at, decided_at, decision_note")
      .eq("event_id", eventId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle()
    if (err) setError("Cancellation requests could not be loaded. Refresh to try again.")
    else setRequest(data as CancellationRequest | null)
  }, [eventId])

  useEffect(() => { void load() }, [load])

  const decide = async (approve: boolean) => {
    if (!request) return
    if (!approve && !note.trim()) return setError("Tell the organizer why the request is declined.")
    if (approve && !window.confirm("Cancel this event? Every unused ticket is cancelled and refunds start straight away. This cannot be undone.")) return
    setBusy(true)
    setError(null)
    const { data, error: err } = await supabase.rpc("decide_event_cancellation", {
      p_request_id: request.id, p_approve: approve, p_note: note.trim() || null,
    })
    setBusy(false)
    if (err || data?.error) setError(data?.error ?? "The decision was not saved. Please try again.")
    else setNote("")
    await load()
    onDecided()
  }

  if (!request) return error ? <p role="alert" className="text-sm text-red-600">{error}</p> : null

  return (
    <section aria-label="Cancellation request" className={`rounded-xl border p-4 shadow-soft sm:p-6 ${request.status === "pending" ? "border-amber-300 bg-amber-50" : "border-neutral-200 bg-white"}`}>
      <h4 className="text-base font-bold text-neutral-900">
        {request.status === "pending" ? "The organizer asked to cancel this event" : `Cancellation request ${request.status}`}
      </h4>
      <p className="mt-1 text-xs text-neutral-500">
        Requested {new Date(request.created_at).toLocaleString()}
        {request.decided_at ? ` · closed ${new Date(request.decided_at).toLocaleString()}` : " · new bookings are paused until you decide"}
      </p>
      <p className="mt-3 text-sm text-neutral-700">{request.reason || "No reason was given."}</p>
      {request.decision_note && <p className="mt-2 text-sm text-neutral-600">Your note: {request.decision_note}</p>}
      {request.status === "pending" && (
        <div className="mt-4 space-y-3">
          <label className="block text-xs font-medium text-neutral-600">
            Note to the organizer (required to decline)
            <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={2}
              className="mt-1 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm" />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => void decide(true)} className="rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
              {busy ? "Saving…" : "Approve and refund"}
            </button>
            <button type="button" disabled={busy} onClick={() => void decide(false)} className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50">
              Decline
            </button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
    </section>
  )
}

import { useCallback, useEffect, useId, useState } from "react"
import { supabase } from "../supabase"

/** Emergency stop for every new booking on the platform. */
export default function SalesPauseCard() {
  const [paused, setPaused] = useState<boolean | null>(null)
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reasonId = useId()

  const load = useCallback(async () => {
    const { data, error: err } = await supabase.rpc("admin_get_sales_paused")
    if (err || typeof data !== "boolean") return setError("We could not check whether bookings are paused. Please refresh.")
    setError(null)
    setPaused(data)
  }, [])
  useEffect(() => { void load() }, [load])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || paused === null || reason.trim().length < 5) return
    setBusy(true)
    const { error: err } = await supabase.rpc("admin_set_sales_paused", { p_paused: !paused, p_reason: reason.trim() })
    setBusy(false)
    if (err) return setError(paused ? "Bookings were not resumed. Please try again." : "Bookings were not paused. Please try again.")
    setOpen(false)
    setReason("")
    await load()
  }

  return (
    <section
      aria-label="New bookings"
      className={`rounded-2xl border p-6 shadow-xs ${paused ? "border-red-300 bg-red-50" : "border-neutral-200 bg-white"}`}
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-neutral-900">
            {paused === null ? "New bookings" : paused ? "New bookings are paused" : "New bookings are open"}
          </h3>
          <p className="mt-1 text-sm text-neutral-600">
            {paused
              ? "Nobody can book any event. Tickets, check-in, refunds and payments already started keep working."
              : "Pause every new booking on the platform in an emergency. Existing tickets, check-in and refunds keep working."}
          </p>
        </div>
        {paused !== null && !open && (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className={`shrink-0 rounded-lg px-4 py-2 text-sm font-semibold text-white ${paused ? "bg-neutral-900 hover:bg-neutral-700" : "bg-red-600 hover:bg-red-700"}`}
          >
            {paused ? "Resume bookings" : "Pause bookings"}
          </button>
        )}
      </div>
      {open && (
        <form onSubmit={submit} className="mt-4 space-y-3">
          <label htmlFor={reasonId} className="block text-sm font-medium text-neutral-700">
            Reason (kept in the audit log)
          </label>
          <input
            id={reasonId}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={300}
            autoFocus
            className="w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm"
          />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy || reason.trim().length < 5}
              className="rounded-lg bg-neutral-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {busy ? "Saving…" : paused ? "Resume all bookings" : "Pause all bookings"}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={busy} className="rounded-lg px-4 py-2 text-sm text-neutral-600">
              Close
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
    </section>
  )
}

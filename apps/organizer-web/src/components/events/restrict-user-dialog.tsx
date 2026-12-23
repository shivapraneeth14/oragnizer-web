import { useState } from "react"
import { supabase } from "../../supabase"
import Dialog from "../dialog"

const DURATIONS = [
  ["24h", "24 hours"],
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["indefinite", "Until lifted"],
] as const

interface Props {
  eventId: string
  person: { id: string; name: string }
  onClose: () => void
  onDone: () => void
}

export default function RestrictUserDialog({ eventId, person, onClose, onDone }: Props) {
  const [duration, setDuration] = useState<string>("24h")
  const [reason, setReason] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function confirm() {
    setSaving(true)
    setError(null)
    const { error: rpcError } = await supabase.rpc("restrict_from_discussion", {
      p_event_id: eventId, p_user_id: person.id, p_duration: duration, p_reason: reason.trim() || null,
    })
    setSaving(false)
    if (rpcError) setError(rpcError.message)
    else onDone()
  }

  return (
    <Dialog onClose={onClose} labelledBy="restrict-user-title" backdrop="dim" dismissible={!saving}>
      <div className="w-full max-w-sm rounded-2xl border border-neutral-200 bg-white p-5 shadow-[var(--shadow-strong)] sm:p-6">
        <h3 id="restrict-user-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">
          Restrict {person.name}
        </h3>
        <p className="mt-2 text-sm text-neutral-600">
          They can still read discussions, buy tickets and attend. They cannot post. If you moderate the whole community, they also lose membership and cannot rejoin until this ends.
        </p>
        <label className="mt-4 block text-xs font-semibold text-neutral-600">
          For how long
          <select value={duration} onChange={(e) => setDuration(e.target.value)} className="chigzo-input mt-1 w-full font-normal">
            {DURATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="mt-3 block text-xs font-semibold text-neutral-600">
          Reason (optional, shown to them)
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="chigzo-input mt-1 w-full font-normal" />
        </label>
        {error && <p role="alert" className="mt-2 text-sm text-red-500">{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} disabled={saving} className="chigzo-btn chigzo-btn-outline flex-1">Back</button>
          <button type="button" onClick={confirm} disabled={saving} className="chigzo-btn flex-1 border border-red-600 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
            {saving ? "Restricting..." : "Restrict"}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

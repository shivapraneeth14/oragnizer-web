import { useState } from "react"
import { supabase } from "../supabase"

export interface ReportToReview {
  id: string
  target_type: "event_message" | "community" | "event" | "user"
  reason: string
  evidence: Record<string, unknown> | null
}

const ACTIONS = [
  { value: "dismiss", label: "Dismiss — no rule was broken" },
  { value: "warn", label: "Send a warning" },
  { value: "remove_message", label: "Remove the message", messageOnly: true },
  { value: "restrict_discussion", label: "Block from the community's discussions", messageOnly: true },
  { value: "resolved", label: "Handled another way" },
] as const

const DURATIONS = [["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"], ["indefinite", "Until lifted"]] as const

/** Carries out a decision and closes every open report about the same thing. */
export default function ModerateReportModal({ report, onClose, onDone }: { report: ReportToReview; onClose: () => void; onDone: () => void }) {
  const [action, setAction] = useState<string>("dismiss")
  const [duration, setDuration] = useState("24h")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (action === "warn" && !note.trim()) return setError("Write the warning to send.")
    setBusy(true)
    setError(null)
    const { data, error: err } = await supabase.rpc("admin_moderate_report", {
      p_report_id: report.id, p_action: action, p_note: note.trim() || null, p_duration: duration,
    })
    setBusy(false)
    if (err || data?.error) return setError(data?.error ?? "The action was not carried out. Please try again.")
    onDone()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="moderate-title">
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto rounded-xl bg-white p-5 shadow-lg">
        <h4 id="moderate-title" className="text-base font-semibold text-neutral-900">Review report: {report.reason}</h4>
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-neutral-500">Decision</legend>
          {ACTIONS.filter((a) => !("messageOnly" in a) || report.target_type === "event_message").map((a) => (
            <label key={a.value} className="flex items-center gap-2 text-sm text-neutral-700">
              <input type="radio" name="action" value={a.value} checked={action === a.value} onChange={() => setAction(a.value)} />
              {a.label}
            </label>
          ))}
        </fieldset>
        {action === "restrict_discussion" && (
          <label className="block text-xs font-medium text-neutral-600">
            For how long
            <select value={duration} onChange={(e) => setDuration(e.target.value)} className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm">
              {DURATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        )}
        {action !== "dismiss" && (
          <label className="block text-xs font-medium text-neutral-600">
            {action === "warn" ? "Warning the person will receive" : action === "resolved" ? "What you did (kept in the audit log)" : "Reason (the person will see this)"}
            <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm" />
          </label>
        )}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-lg border border-neutral-300 px-3 py-2 text-sm font-medium text-neutral-700 disabled:opacity-50">Close</button>
          <button type="submit" disabled={busy} className="rounded-lg bg-cluvo-primary px-3 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? "Saving…" : "Confirm"}</button>
        </div>
      </form>
    </div>
  )
}

import { useId, useState } from "react"
import { supabase } from "../supabase"
import { verifyLoginCode } from "../lib/mfa"

/** A refund made on the Razorpay Dashboard while the ticket stays valid: Chigzo bears it. */
export default function AcceptRefundLossForm({ razorpayPaymentId, refunded, onClose, onDone }: {
  razorpayPaymentId: string
  refunded: number
  onClose: () => void
  onDone: () => void
}) {
  const [reason, setReason] = useState("")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  const ready = reason.trim().length >= 10 && /^\d{6}$/.test(code.trim())

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError(null)
    try {
      await verifyLoginCode(code)
      const { data, error: err } = await supabase.rpc("admin_accept_refund_loss", { p_razorpay_payment_id: razorpayPaymentId, p_reason: reason.trim() })
      if (err) throw new Error("This may not have been saved. Enter a new code and try again; it will not be recorded twice.")
      if (!data?.ok) throw new Error(data?.error ?? "This was not saved.")
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : "This was not saved.")
    } finally {
      setCode("")
      setBusy(false)
    }
  }

  const field = "mt-1 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm"
  return (
    <form onSubmit={submit} aria-label="Chigzo bears the refund" className="mt-6 grid gap-3 rounded-xl border border-neutral-200 bg-white p-4 sm:grid-cols-2">
      <p className="text-sm text-neutral-700 sm:col-span-2">
        The ticket stays valid and the organizer keeps the sale. The ₹{(refunded / 100).toFixed(2)} already refunded at Razorpay is recorded as Chigzo's loss.
      </p>
      <div>
        <label htmlFor={`${id}r`} className="block text-sm font-medium text-neutral-700">Reason (10 letters or more)</label>
        <input id={`${id}r`} value={reason} onChange={(e) => setReason(e.target.value)} className={field} />
      </div>
      <div>
        <label htmlFor={`${id}c`} className="block text-sm font-medium text-neutral-700">New authenticator code</label>
        <input id={`${id}c`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} className={field} />
      </div>
      {error && <p role="alert" className="text-sm text-red-700 sm:col-span-2">{error}</p>}
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" disabled={busy || !ready} className="rounded-lg bg-neutral-900 px-4 py-2 text-sm font-semibold text-white hover:bg-neutral-700 disabled:opacity-50">{busy ? "Recording…" : "Record as Chigzo's loss"}</button>
        <button type="button" onClick={onClose} disabled={busy} className="rounded-lg border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100 disabled:opacity-50">Back</button>
      </div>
    </form>
  )
}

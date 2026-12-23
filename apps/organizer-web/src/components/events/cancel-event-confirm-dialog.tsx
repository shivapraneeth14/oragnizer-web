import { useEffect, useState } from "react"
import { supabase } from "../../supabase"
import type { Event } from "shared"
import Dialog from "../dialog"

interface Props {
  event: Event
  onClose: () => void
  /** The list and the open event need a refresh. */
  onCancelled: () => void
}

/**
 * Published event: asks Chigzo to cancel it (an admin decides; sales pause now).
 * Draft: nothing was ever sold, so the owner simply deletes it.
 */
export default function CancelEventConfirmDialog({ event, onClose, onCancelled }: Props) {
  const isDraft = event.status === "draft"
  const [ticketCount, setTicketCount] = useState<number | null>(null)
  const [reason, setReason] = useState("")
  const [confirming, setConfirming] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (isDraft) return
    let alive = true
    supabase
      .from("event_attendees")
      .select("id", { count: "exact", head: true })
      .eq("event_id", event.id)
      .eq("status", "confirmed")
      .is("deleted_at", null)
      .then(({ count, error: countError }) => {
        if (alive && !countError) setTicketCount(count ?? 0)
      })
    return () => { alive = false }
  }, [event.id, isDraft])

  async function deleteDraft() {
    const { data, error: deleteError } = await supabase.from("events").delete().eq("id", event.id).select("id")
    if (deleteError) throw deleteError
    if (!data?.length) throw new Error("Only the community owner can delete a draft.")
    onCancelled()
  }

  async function requestCancellation() {
    const { data, error: requestError } = await supabase.functions.invoke("cancel-event", {
      body: { event_id: event.id, reason: reason.trim() || null },
    })
    if (requestError) {
      let msg = "We could not send your request. Please try again."
      try {
        const body = await (requestError as { context?: Response }).context?.clone().json()
        if (body?.error) msg = body.error
      } catch { /* keep the plain message */ }
      throw new Error(msg)
    }
    if (data?.error) throw new Error(data.error)
    setSent(true)
  }

  async function handleConfirm() {
    setConfirming(true)
    setError(null)
    try {
      await (isDraft ? deleteDraft() : requestCancellation())
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setConfirming(false)
    }
  }

  const close = sent ? onCancelled : onClose
  return (
    <Dialog onClose={close} labelledBy="cancel-event-title" backdrop="dim" dismissible={!confirming}>
      <div className="max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-5 shadow-[var(--shadow-strong)] sm:p-6">
        <h3 id="cancel-event-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">
          {sent ? "Request sent" : isDraft ? "Delete draft" : "Request cancellation"}
        </h3>
        <p className="mt-1 text-sm text-neutral-500">"{event.title}"</p>
        {sent ? (
          <>
            <p role="status" className="mt-3 text-sm text-neutral-600">
              Ticket sales are paused. Chigzo will review your request and notify you. Existing tickets stay valid until then.
            </p>
            <button type="button" onClick={close} className="chigzo-btn chigzo-btn-primary mt-4 w-full">Done</button>
          </>
        ) : (
          <>
            <p className="mt-3 text-sm text-neutral-600">
              {isDraft
                ? "This draft will be deleted. This cannot be undone."
                : "Chigzo reviews every cancellation. Ticket sales pause now. If it is approved, unused tickets are cancelled and the ticket price is refunded; the platform fee is not. If it is declined, sales continue."}
            </p>
            {!isDraft && ticketCount !== null && ticketCount > 0 && (
              <div className="mt-3 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
                <span className="font-bold">{ticketCount.toLocaleString("en-IN")}</span> unused ticket{ticketCount !== 1 ? "s" : ""} would be cancelled.
              </div>
            )}
            {!isDraft && (
              <label className="mt-3 block text-xs font-semibold text-neutral-600">
                Reason (optional)
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={1000}
                  rows={3}
                  className="chigzo-input mt-1 w-full font-normal"
                />
              </label>
            )}
            {error && <p role="alert" className="mt-2 text-sm text-red-500">{error}</p>}
            <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:gap-3">
              <button type="button" onClick={onClose} className="chigzo-btn chigzo-btn-outline w-full sm:flex-1" disabled={confirming}>
                {isDraft ? "Keep draft" : "Keep event"}
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={confirming}
                className="chigzo-btn w-full border border-red-600 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 sm:flex-1"
              >
                {confirming ? (isDraft ? "Deleting..." : "Sending...") : isDraft ? "Delete draft" : "Send request"}
              </button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}

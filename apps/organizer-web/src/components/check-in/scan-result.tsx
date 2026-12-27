import { useEffect, useRef } from "react"
import Dialog from "../dialog"

export interface ScanResult {
  success: boolean
  message: string
  attendee_name?: string
  event_title?: string
  already_checked_in?: boolean
  /** The server gave no answer, so the same ticket may be scanned again at once. */
  retry?: boolean
}

interface Props {
  result: ScanResult | null
  onDismiss: () => void
}

const VISIBLE_MS = 2000

/** The message after a check-in. Closes by itself, with the cross, or with a tap. */
export function ScanMessage({ result, onDismiss }: { result: ScanResult; onDismiss: () => void }) {
  // The parent re-renders while the message is open; that must not restart the time.
  const onDismissRef = useRef(onDismiss)
  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])
  useEffect(() => {
    const timer = setTimeout(() => onDismissRef.current(), VISIBLE_MS)
    return () => clearTimeout(timer)
  }, [result])

  const text = result.message.toLowerCase()
  const checkedIn = result.success && !result.already_checked_in
  const isWrongEvent = text.includes("wrong event")
  const isOtherOrganizer = text.includes("another organizer") || text.includes("another community")
  const title = checkedIn
    ? "Checked In"
    : result.already_checked_in
      ? "Already Scanned"
      : isWrongEvent
        ? "Wrong Event"
        : isOtherOrganizer
          ? "Invalid Ticket"
          : "Failed"
  const color = checkedIn ? "bg-success" : result.already_checked_in ? "bg-warning" : "bg-error"

  return (
    <div
      role="status"
      onClick={onDismiss}
      className={`${color} flex w-full cursor-pointer items-start gap-2 rounded-xl py-3 pl-4 pr-1 text-left text-white shadow-[var(--shadow-strong)]`}
    >
      <div className="min-w-0 flex-1 break-words">
        <p id="scan-result-title" className="font-display text-lg font-bold">{title}</p>
        {result.attendee_name && <p className="text-base font-semibold">{result.attendee_name}</p>}
        <p className="text-sm">{result.message}</p>
        {result.event_title && <p className="text-sm">{result.event_title}</p>}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Close message"
        className="-mt-2 flex h-11 w-11 shrink-0 items-center justify-center"
      >
        <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  )
}

/** The same message on its own, for a check-in made outside the scan window. */
export default function ScanResultOverlay({ result, onDismiss }: Props) {
  if (!result) return null
  return (
    <Dialog onClose={onDismiss} labelledBy="scan-result-title" backdrop="dark">
      <div className="w-full max-w-sm">
        <ScanMessage result={result} onDismiss={onDismiss} />
      </div>
    </Dialog>
  )
}

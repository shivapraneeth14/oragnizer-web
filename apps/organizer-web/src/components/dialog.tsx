import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from "react"

type Backdrop = "dim" | "dark" | "darker" | "black"

const BACKDROP_CLASS: Record<Backdrop, string> = {
  dim: "chigzo-dialog--dim",
  dark: "",
  darker: "chigzo-dialog--darker",
  black: "chigzo-dialog--black",
}

interface DialogProps {
  onClose: () => void
  /** id of the element that titles the dialog (for screen readers). */
  labelledBy?: string
  backdrop?: Backdrop
  /** Escape and backdrop-click close the dialog by default. */
  dismissible?: boolean
  /** Extra classes for the centering wrapper (padding, alignment, etc.). */
  className?: string
  children: ReactNode
}

/**
 * Accessible modal built on the native <dialog> element. showModal() gives us
 * a focus trap, Escape handling, an inert background and top-layer stacking;
 * this wrapper adds scroll locking, focus restoration and backdrop dismissal.
 *
 * Mount it only while the dialog should be open.
 */
export default function Dialog({
  onClose,
  labelledBy,
  backdrop = "dark",
  dismissible = true,
  className = "p-4",
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return

    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    if (!el.open) el.showModal()

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"

    return () => {
      if (el.open) el.close()
      document.body.style.overflow = previousOverflow
      restoreFocusRef.current?.focus?.()
    }
  }, [])

  const handleCancel = (event: React.SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault()
    if (dismissible) onClose()
  }

  const handleClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    // The wrapper below is pointer-events-none, so clicks on the backdrop
    // (or the empty area around the panel) are received by the dialog itself.
    if (dismissible && event.target === ref.current) onClose()
  }

  return (
    <dialog
      ref={ref}
      aria-modal="true"
      aria-labelledby={labelledBy}
      onCancel={handleCancel}
      onClick={handleClick}
      className={`chigzo-dialog fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-visible border-0 bg-transparent p-0 text-inherit ${BACKDROP_CLASS[backdrop]}`}
    >
      <div className={`pointer-events-none flex h-full w-full items-center justify-center [&>*]:pointer-events-auto ${className}`}>
        {children}
      </div>
    </dialog>
  )
}

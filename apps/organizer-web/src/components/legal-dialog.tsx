import type { ReactNode } from "react"
import type { LegalSection } from "../legal/privacy-content"
import Dialog from "./dialog"

interface LegalDialogProps {
  title: string
  sections: LegalSection[]
  onClose: () => void
}

function LegalDialog({ title, sections, onClose }: LegalDialogProps) {
  return (
    <Dialog onClose={onClose} labelledBy="legal-dialog-title" backdrop="dark">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-strong">
        <div className="flex items-center justify-between border-b border-neutral-200 px-6 py-4">
          <h2 id="legal-dialog-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-full p-2 text-neutral-400 transition hover:bg-neutral-100 hover:text-neutral-700"
          >
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-[14px] leading-6 text-neutral-600">
          {sections.map((s) => (
            <section key={s.heading}>
              <h3 className="font-display text-[15px] font-bold text-neutral-800">{s.heading}</h3>
              <div className="mt-1.5 space-y-2">{s.body}</div>
            </section>
          ))}
        </div>
        <div className="border-t border-neutral-200 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="chigzo-btn chigzo-btn-primary w-full"
          >
            Close
          </button>
        </div>
      </div>
    </Dialog>
  )
}

export default function LegalDialogHost({
  open,
  title,
  sections,
  onClose,
}: LegalDialogProps & { open: boolean }): ReactNode {
  if (!open) return null
  return <LegalDialog title={title} sections={sections} onClose={onClose} />
}

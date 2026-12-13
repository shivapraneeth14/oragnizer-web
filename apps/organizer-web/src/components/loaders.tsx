function Spinner({ className = "h-8 w-8" }: { className?: string }) {
  return (
    <svg
      className={`animate-spin text-cluvo-primary ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  )
}

export function PageLoader({ label = "Loading..." }: { label?: string }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-neutral-50" role="status" aria-live="polite">
      <div className="flex flex-col items-center gap-3">
        <Spinner />
        <p className="text-sm text-neutral-500">{label}</p>
      </div>
    </div>
  )
}

export function SectionLoader({ label = "Loading..." }: { label?: string }) {
  return (
    <div className="flex items-center justify-center py-20" role="status" aria-live="polite">
      <div className="flex flex-col items-center gap-3">
        <Spinner className="h-7 w-7" />
        <p className="text-sm text-neutral-500">{label}</p>
      </div>
    </div>
  )
}

export function ModalLoader({ label = "Loading..." }: { label?: string }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-neutral-200 bg-white px-8 py-6 shadow-[var(--shadow-strong)]">
        <Spinner className="h-7 w-7" />
        <p className="text-sm text-neutral-500">{label}</p>
      </div>
    </div>
  )
}

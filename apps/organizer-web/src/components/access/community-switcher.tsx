import { useEffect, useRef, useState } from "react"
import { useAccess } from "../../access-context"
import { relationDisplayName, relationPermissionSummary } from "../../lib/access"

interface Props {
  collapsed?: boolean
  onBeforeSwitch?: () => void
}

export default function CommunitySwitcher({ collapsed = false, onBeforeSwitch }: Props) {
  const { relations, activeRelation, switchCommunity } = useAccess()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onDocClick)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDocClick)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  if (!activeRelation) return null

  const initials = (activeRelation.community.name || "?").trim().charAt(0).toUpperCase()
  const canSwitch = relations.length > 1

  if (collapsed) {
    return (
      <div ref={rootRef} className="relative px-3.5 pt-2">
        <button
          type="button"
          onClick={() => canSwitch && setOpen((o) => !o)}
          aria-label={canSwitch ? `Switch community (current: ${activeRelation.community.name})` : activeRelation.community.name}
          aria-haspopup={canSwitch ? "menu" : undefined}
          aria-expanded={canSwitch ? open : undefined}
          title={`${activeRelation.community.name} — ${relationDisplayName(activeRelation)}`}
          className={`mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-white/10 text-sm font-bold text-white ring-1 ring-white/15 ${canSwitch ? "hover:bg-white/15" : ""}`}
        >
          {initials}
        </button>
        {open && (
          <div className="absolute left-16 top-2 z-50 w-72 rounded-xl border border-neutral-200 bg-white p-1.5 text-neutral-800 shadow-xl" role="menu">
            <p className="px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Switch community</p>
            {relations.map((relation) => (
              <button
                key={relation.community.id}
                type="button"
                role="menuitemradio"
                aria-checked={relation.community.id === activeRelation.community.id}
                onClick={() => {
                  onBeforeSwitch?.()
                  switchCommunity(relation.community.id)
                  setOpen(false)
                }}
                className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left hover:bg-neutral-50"
              >
                <span className="mt-0.5 text-xs text-cluvo-primary">{relation.community.id === activeRelation.community.id ? "✓" : ""}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{relation.community.name}</span>
                  <span className="block truncate text-xs text-neutral-500">{relationDisplayName(relation)} · {relationPermissionSummary(relation)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative mx-3.5 mt-2">
      <button
        type="button"
        onClick={() => canSwitch && setOpen((o) => !o)}
        aria-haspopup={canSwitch ? "menu" : undefined}
        aria-expanded={canSwitch ? open : undefined}
        className={`flex w-full items-start gap-2 rounded-xl border border-white/15 bg-white/10 px-3 py-2.5 text-left transition ${canSwitch ? "hover:bg-white/15" : "cursor-default"}`}
      >
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/15 text-xs font-bold text-white">
          {initials}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-white">{activeRelation.community.name}</span>
          <span className="mt-0.5 block truncate text-[11px] text-white/70">{relationDisplayName(activeRelation)}</span>
        </span>
        {canSwitch && (
          <span className="mt-1 shrink-0 text-[10px] text-white/60" aria-hidden="true">▾</span>
        )}
      </button>

      {open && canSwitch && (
        <div className="absolute left-0 right-0 top-full z-50 mt-2 min-w-[260px] rounded-xl border border-neutral-200 bg-white p-1.5 text-neutral-800 shadow-xl" role="menu">
          <p className="px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Switch community</p>
          <div className="max-h-72 overflow-y-auto">
            {relations.map((relation) => (
              <button
                key={relation.community.id}
                type="button"
                role="menuitemradio"
                aria-checked={relation.community.id === activeRelation.community.id}
                onClick={() => {
                  onBeforeSwitch?.()
                  switchCommunity(relation.community.id)
                  setOpen(false)
                }}
                className={`flex w-full items-start gap-2 rounded-lg px-3 py-2.5 text-left transition ${relation.community.id === activeRelation.community.id ? "bg-cluvo-soft" : "hover:bg-neutral-50"}`}
              >
                <span className="mt-0.5 w-4 shrink-0 text-xs text-cluvo-primary">{relation.community.id === activeRelation.community.id ? "✓" : ""}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-neutral-800">{relation.community.name}</span>
                  <span className="block truncate text-[11px] text-neutral-500">{relationDisplayName(relation)} · {relationPermissionSummary(relation)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

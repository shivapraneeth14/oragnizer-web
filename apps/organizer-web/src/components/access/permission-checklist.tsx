import { useEffect, useState } from "react"
import {
  EVENT_SCOPED_PERMISSIONS,
  PERMISSION_GROUPS,
  type PermissionId,
  type PermissionMeta,
} from "../../lib/access"

interface Props {
  selected: PermissionId[]
  onChange: (next: PermissionId[]) => void
  scope: "community" | "event"
  disabled?: boolean
}

export default function PermissionChecklist({ selected, onChange, scope, disabled = false }: Props) {
  const selectedSet = new Set(selected)
  const hasViewEvents = selectedSet.has("events.view")
  const hasDiscussion = selectedSet.has("discussions.moderate")
  const [discussionOpen, setDiscussionOpen] = useState(hasViewEvents)

  useEffect(() => {
    if (!hasViewEvents) setDiscussionOpen(false)
    else setDiscussionOpen(true)
  }, [hasViewEvents])

  const toggle = (permission: PermissionId) => {
    if (disabled) return
    const currentlySelected = selectedSet.has(permission)
    let next = currentlySelected
      ? selected.filter((p) => p !== permission)
      : [...selected, permission]
    // Viewing events is a hard prerequisite for discussion moderation.
    if (permission === "events.view" && currentlySelected) {
      next = next.filter((p) => p !== "discussions.moderate")
    }
    onChange(next)
  }

  const isVisible = (perm: PermissionMeta) =>
    scope === "community" || EVENT_SCOPED_PERMISSIONS.has(perm.id)

  const renderPermissionRow = (perm: PermissionMeta) => {
    const unsupported = !isVisible(perm)
    const checked = selectedSet.has(perm.id)
    return (
      <label
        key={perm.id}
        className={`flex cursor-pointer items-start gap-3 px-3.5 py-3 transition ${unsupported ? "cursor-not-allowed opacity-50" : "hover:bg-neutral-50"}`}
      >
        <input
          type="checkbox"
          checked={checked && !unsupported}
          disabled={disabled || unsupported}
          onChange={() => toggle(perm.id)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-cluvo-primary"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-neutral-800">{perm.label}</span>
            {perm.sensitive && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                ⚠ Sensitive
              </span>
            )}
            {unsupported && (
              <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-500">
                Whole community only
              </span>
            )}
          </span>
          <span className="mt-0.5 block text-xs text-neutral-500">{perm.description}</span>
        </span>
      </label>
    )
  }

  return (
    <div className="space-y-4">
      {PERMISSION_GROUPS.map((group) => {
        const topPermissions = group.permissions.filter((p) => !p.subGroup)
        const subPermissions = group.permissions.filter((p) => p.subGroup)
        const selectableTop = topPermissions.filter(isVisible)
        const visibleSub = subPermissions.filter(
          (p) => isVisible(p) && (!p.requires || selectedSet.has(p.requires)),
        )
        if (selectableTop.length === 0 && visibleSub.length === 0) return null
        const allSelected = selectableTop.length > 0 && selectableTop.every((p) => selectedSet.has(p.id))
        const groupIds = group.permissions.map((p) => p.id)

        return (
          <fieldset key={group.id} className="rounded-xl border border-neutral-200 bg-white">
            <legend className="sr-only">{group.label}</legend>
            <div className="flex items-center justify-between border-b border-neutral-100 px-3.5 py-2.5">
              <span className="text-[11px] font-bold uppercase tracking-wide text-neutral-500">{group.label}</span>
              <button
                type="button"
                disabled={disabled || selectableTop.length === 0}
                onClick={() => {
                  if (allSelected) {
                    onChange(selected.filter((p) => !groupIds.includes(p)))
                  } else {
                    onChange(Array.from(new Set([...selected, ...selectableTop.map((p) => p.id)])))
                  }
                }}
                className="text-[11px] font-semibold text-cluvo-primary hover:underline disabled:opacity-50"
              >
                {allSelected ? "Clear" : "Select all"}
              </button>
            </div>
            <div className="divide-y divide-neutral-50">
              {topPermissions.map(renderPermissionRow)}
            </div>

            {subPermissions.length > 0 && hasViewEvents && (
              <div className="border-t border-neutral-100">
                <button
                  type="button"
                  aria-expanded={discussionOpen}
                  aria-controls={`permission-subgroup-${group.id}`}
                  onClick={() => setDiscussionOpen((open) => !open)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-neutral-50"
                >
                  <span className="flex items-center gap-2">
                    <span className="text-xs text-neutral-400" aria-hidden="true">{discussionOpen ? "▾" : "▸"}</span>
                    <span className="text-xs font-semibold text-neutral-700">Discussion moderation</span>
                    <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-500">
                      Optional
                    </span>
                  </span>
                  {hasDiscussion && (
                    <span className="text-[10px] font-semibold text-cluvo-primary">Selected</span>
                  )}
                </button>
                {discussionOpen && (
                  <div id={`permission-subgroup-${group.id}`} className="border-t border-neutral-50 bg-neutral-50/40">
                    {visibleSub.map((perm) => (
                      <div key={perm.id}>
                        <label className="flex cursor-pointer items-start gap-3 px-3.5 py-3 pl-9 transition hover:bg-neutral-50">
                          <input
                            type="checkbox"
                            checked={selectedSet.has(perm.id)}
                            disabled={disabled}
                            onChange={() => toggle(perm.id)}
                            className="mt-0.5 h-4 w-4 shrink-0 accent-cluvo-primary"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium text-neutral-800">{perm.label}</span>
                            <span className="mt-0.5 block text-xs text-neutral-500">{perm.description}</span>
                            <span className="mt-1 block text-[11px] text-neutral-400">
                              Shown because View events is selected
                            </span>
                          </span>
                        </label>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </fieldset>
        )
      })}
    </div>
  )
}

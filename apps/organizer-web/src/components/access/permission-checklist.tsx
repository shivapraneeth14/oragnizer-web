import {
  EVENT_SCOPED_PERMISSIONS,
  PERMISSION_GROUPS,
  type PermissionId,
} from "../../lib/access"

interface Props {
  selected: PermissionId[]
  onChange: (next: PermissionId[]) => void
  scope: "community" | "event"
  disabled?: boolean
}

export default function PermissionChecklist({ selected, onChange, scope, disabled = false }: Props) {
  const selectedSet = new Set(selected)

  const toggle = (permission: PermissionId) => {
    if (disabled) return
    if (selectedSet.has(permission)) {
      onChange(selected.filter((p) => p !== permission))
    } else {
      onChange([...selected, permission])
    }
  }

  return (
    <div className="space-y-4">
      {PERMISSION_GROUPS.map((group) => {
        const groupSelectable = group.permissions.filter((p) => scope === "community" || EVENT_SCOPED_PERMISSIONS.has(p.id))
        if (groupSelectable.length === 0) return null
        const allSelected = groupSelectable.every((p) => selectedSet.has(p.id))
        return (
          <fieldset key={group.id} className="rounded-xl border border-neutral-200 bg-white">
            <legend className="sr-only">{group.label}</legend>
            <div className="flex items-center justify-between border-b border-neutral-100 px-3.5 py-2.5">
              <span className="text-[11px] font-bold uppercase tracking-wide text-neutral-500">{group.label}</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  const ids = groupSelectable.map((p) => p.id)
                  if (allSelected) {
                    onChange(selected.filter((p) => !ids.includes(p)))
                  } else {
                    onChange(Array.from(new Set([...selected, ...ids])))
                  }
                }}
                className="text-[11px] font-semibold text-cluvo-primary hover:underline disabled:opacity-50"
              >
                {allSelected ? "Clear" : "Select all"}
              </button>
            </div>
            <div className="divide-y divide-neutral-50">
              {group.permissions.map((perm) => {
                const unsupported = scope === "event" && !EVENT_SCOPED_PERMISSIONS.has(perm.id)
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
              })}
            </div>
          </fieldset>
        )
      })}
    </div>
  )
}

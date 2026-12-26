import { useEffect, useMemo, useState } from "react"
import Dialog from "../dialog"
import PermissionChecklist from "./permission-checklist"
import {
  EVENT_SCOPED_PERMISSIONS,
  OWNER_ONLY_NOTE,
  PERMISSION_PRESETS,
  normalizePermissionSelection,
  type AccessGrantListRow,
  type EventSummary,
  type PermissionId,
  type PresetId,
} from "../../lib/access"
import {
  AccessApiError,
  grantAccess,
  lookupAccessEmail,
  updateAccess,
  type LookupResult,
} from "../../lib/access-api"

interface Props {
  mode: "create" | "edit"
  communityId: string
  events: EventSummary[]
  grant?: AccessGrantListRow | null
  onClose: () => void
  onSaved: () => void
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type LookupState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "done"; result: LookupResult }
  | { state: "error"; message: string }

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function AccessGrantForm({ mode, communityId, events, grant, onClose, onSaved }: Props) {
  const [email, setEmail] = useState(grant?.email ?? "")
  const [lookup, setLookup] = useState<LookupState>({ state: "idle" })
  const [scope, setScope] = useState<"community" | "event">(grant?.event_id ? "event" : "community")
  const [eventId, setEventId] = useState<string>(grant?.event_id ?? "")
  const [permissions, setPermissions] = useState<PermissionId[]>(
    normalizePermissionSelection((grant?.permissions ?? []) as readonly string[]),
  )
  const [preset, setPreset] = useState<PresetId>("custom")
  const [expiresAt, setExpiresAt] = useState<string>(toLocalInput(grant?.expires_at ?? null))
  const [autoExpire, setAutoExpire] = useState<boolean>(mode === "create" && Boolean(grant?.event_id))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; event?: string; permissions?: string; expiry?: string }>({})

  useEffect(() => {
    if (mode === "edit") return
    const trimmed = email.trim().toLowerCase()
    if (!EMAIL_RE.test(trimmed)) {
      setLookup({ state: "idle" })
      return
    }
    let cancelled = false
    setLookup({ state: "loading" })
    const timer = setTimeout(async () => {
      try {
        const result = await lookupAccessEmail(communityId, trimmed)
        if (!cancelled) setLookup({ state: "done", result })
      } catch (err) {
        if (!cancelled) {
          setLookup({
            state: "error",
            message: err instanceof AccessApiError ? err.message : "Could not check that email right now.",
          })
        }
      }
    }, 450)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [email, communityId, mode])

  const eventOptions = useMemo(
    () => events.filter((e) => e.status !== "cancelled"),
    [events],
  )

  const availablePresets = useMemo(
    () => PERMISSION_PRESETS.filter((p) => !(scope === "event" && p.id === "co_organizer")),
    [scope],
  )

  const applyPreset = (id: PresetId) => {
    setPreset(id)
    const p = PERMISSION_PRESETS.find((x) => x.id === id)
    if (!p) return
    if (p.scope) {
      setScope(p.scope)
      if (p.scope === "event") {
        setPermissions(normalizePermissionSelection(p.permissions.filter((x) => EVENT_SCOPED_PERMISSIONS.has(x))))
        if (mode === "create") setAutoExpire(true)
      } else {
        setPermissions(normalizePermissionSelection(p.permissions))
      }
    } else if (p.permissions.length > 0) {
      setPermissions(normalizePermissionSelection(scope === "event" ? p.permissions.filter((x) => EVENT_SCOPED_PERMISSIONS.has(x)) : p.permissions))
    }
    setFieldErrors((prev) => ({ ...prev, permissions: undefined }))
  }

  const handleScopeChange = (next: "community" | "event") => {
    setScope(next)
    setPreset("custom")
    if (next === "event") {
      setPermissions((prev) => normalizePermissionSelection(prev.filter((p) => EVENT_SCOPED_PERMISSIONS.has(p))))
      if (mode === "create") setAutoExpire(true)
    } else {
      setAutoExpire(false)
    }
  }

  const handlePermissionsChange = (next: PermissionId[]) => {
    const normalized = normalizePermissionSelection(next)
    setPermissions(normalized)
    setPreset("custom")
    if (normalized.length > 0) setFieldErrors((prev) => ({ ...prev, permissions: undefined }))
  }

  const validate = (): boolean => {
    const errors: typeof fieldErrors = {}
    if (mode === "create") {
      const trimmed = email.trim().toLowerCase()
      if (!trimmed) errors.email = "Enter an email address."
      else if (!EMAIL_RE.test(trimmed)) errors.email = "Enter a valid email address."
    }
    if (scope === "event" && !eventId) errors.event = "Select an event."
    if (permissions.length === 0) errors.permissions = "Select at least one permission."
    if (permissions.includes("discussions.moderate") && !permissions.includes("events.view")) {
      errors.permissions = "Moderate discussions requires View events."
    }
    if (scope === "event" && permissions.some((p) => !EVENT_SCOPED_PERMISSIONS.has(p))) {
      errors.permissions = "Remove whole-community-only permissions or choose whole community access."
    }
    if (!(scope === "event" && autoExpire && mode === "create") && expiresAt) {
      const parsed = new Date(expiresAt)
      if (Number.isNaN(parsed.getTime())) errors.expiry = "Enter a valid expiry date."
      else if (parsed.getTime() <= Date.now()) errors.expiry = "Expiry must be in the future."
    }
    setFieldErrors(errors)
    return Object.keys(errors).length === 0
  }

  const handleSubmit = async () => {
    setError(null)
    if (!validate()) return
    setSaving(true)
    try {
      const expiresIso = expiresAt ? new Date(expiresAt).toISOString() : null
      const normalizedPermissions = normalizePermissionSelection(permissions)
      if (mode === "create") {
        await grantAccess({
          community_id: communityId,
          email: email.trim().toLowerCase(),
          scope,
          event_id: scope === "event" ? eventId : null,
          permissions: normalizedPermissions,
          ...(scope === "event" && autoExpire ? { auto_expire: true } : { expires_at: expiresIso }),
        })
      } else if (grant) {
        await updateAccess({
          community_id: communityId,
          grant_id: grant.id,
          scope,
          event_id: scope === "event" ? eventId : null,
          permissions: normalizedPermissions,
          expires_at: expiresAt ? expiresIso : null,
        })
      }
      onSaved()
    } catch (err) {
      setError(err instanceof AccessApiError ? err.message : "Something went wrong. Please try again.")
    } finally {
      setSaving(false)
    }
  }

  const title = mode === "create" ? "Add access" : "Edit access"
  const lookedUp = lookup.state === "done" ? lookup.result : null
  const fullName = lookedUp?.user
    ? [lookedUp.user.first_name, lookedUp.user.last_name].filter(Boolean).join(" ").trim()
    : ""

  return (
    <Dialog onClose={() => { if (!saving) onClose() }} labelledBy="access-form-title" className="p-3 sm:p-4">
      <div className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-neutral-100 px-5 py-4">
          <h3 id="access-form-title" className="font-display text-lg font-bold text-cluvo-primary">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
            className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-50"
          >
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
              {error}
            </div>
          )}

          <div className="space-y-4">
            <div>
              <label htmlFor="access-email" className="mb-1 block text-xs font-semibold text-neutral-700">
                Email address *
              </label>
              <input
                id="access-email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  setFieldErrors((p) => ({ ...p, email: undefined }))
                }}
                readOnly={mode === "edit"}
                disabled={saving}
                placeholder="name@example.com"
                autoComplete="off"
                aria-invalid={Boolean(fieldErrors.email)}
                className={`chigzo-input w-full ${mode === "edit" ? "bg-neutral-50 text-neutral-500" : ""} ${fieldErrors.email ? "border-red-400" : ""}`}
              />
              {fieldErrors.email && <p role="alert" className="mt-1 text-xs text-red-600">{fieldErrors.email}</p>}
              {mode === "create" && (
                <div className="mt-2 text-xs" aria-live="polite">
                  {lookup.state === "loading" && <p className="text-neutral-500">Checking account…</p>}
                  {lookup.state === "error" && (
                    <p role="alert" className="text-amber-700">{lookup.message} You can still add access — we'll match this email when they sign in.</p>
                  )}
                  {lookup.state === "done" && lookedUp?.is_owner && (
                    <p role="alert" className="text-red-600">This is the community owner and already has full access.</p>
                  )}
                  {lookup.state === "done" && lookedUp?.found && !lookedUp.is_owner && (
                    <p className="text-green-700">
                      ✓ Account found{fullName || lookedUp.user?.username
                        ? `: ${fullName || `@${lookedUp.user?.username}`}`
                        : ""}
                    </p>
                  )}
                  {lookup.state === "done" && !lookedUp?.found && (
                    <p className="text-amber-700">
                      No account yet. Access will stay <strong>Pending</strong> and activate when this person signs up or logs in with this email.
                    </p>
                  )}
                </div>
              )}
            </div>

            <fieldset>
              <legend className="mb-1.5 block text-xs font-semibold text-neutral-700">Access for *</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className={`flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2.5 text-sm ${scope === "community" ? "border-cluvo-primary bg-cluvo-soft/40" : "border-neutral-200"}`}>
                  <input
                    type="radio"
                    name="access-scope"
                    checked={scope === "community"}
                    onChange={() => handleScopeChange("community")}
                    disabled={saving}
                    className="mt-0.5 accent-cluvo-primary"
                  />
                  <span>
                    <span className="block font-medium text-neutral-800">Whole community</span>
                    <span className="block text-xs text-neutral-500">Works across every event</span>
                  </span>
                </label>
                <label className={`flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2.5 text-sm ${scope === "event" ? "border-cluvo-primary bg-cluvo-soft/40" : "border-neutral-200"}`}>
                  <input
                    type="radio"
                    name="access-scope"
                    checked={scope === "event"}
                    onChange={() => handleScopeChange("event")}
                    disabled={saving}
                    className="mt-0.5 accent-cluvo-primary"
                  />
                  <span>
                    <span className="block font-medium text-neutral-800">Specific event</span>
                    <span className="block text-xs text-neutral-500">Only one event</span>
                  </span>
                </label>
              </div>
            </fieldset>

            {scope === "event" && (
              <div>
                <label htmlFor="access-event" className="mb-1 block text-xs font-semibold text-neutral-700">Event *</label>
                <select
                  id="access-event"
                  value={eventId}
                  onChange={(e) => {
                    setEventId(e.target.value)
                    setFieldErrors((p) => ({ ...p, event: undefined }))
                  }}
                  disabled={saving}
                  aria-invalid={Boolean(fieldErrors.event)}
                  className={`chigzo-input w-full ${fieldErrors.event ? "border-red-400" : ""}`}
                >
                  <option value="">Select an event…</option>
                  {eventOptions.map((e) => (
                    <option key={e.id} value={e.id}>{e.title}</option>
                  ))}
                </select>
                {eventOptions.length === 0 && (
                  <p className="mt-1 text-xs text-neutral-500">No events available in this community yet.</p>
                )}
                {fieldErrors.event && <p role="alert" className="mt-1 text-xs text-red-600">{fieldErrors.event}</p>}
              </div>
            )}

            <div>
              <p className="mb-1.5 text-xs font-semibold text-neutral-700">Quick presets</p>
              <div className="flex flex-wrap gap-1.5">
                {availablePresets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPreset(p.id)}
                    disabled={saving}
                    title={p.description}
                    aria-pressed={preset === p.id}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                      preset === p.id
                        ? "border-cluvo-primary bg-cluvo-primary text-white"
                        : "border-neutral-200 bg-white text-neutral-600 hover:border-cluvo-primary/40 hover:text-cluvo-primary"
                    } disabled:opacity-50`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="mb-1.5 text-xs font-semibold text-neutral-700">Permissions *</p>
              <PermissionChecklist
                selected={permissions}
                onChange={handlePermissionsChange}
                scope={scope}
                disabled={saving}
              />
              {fieldErrors.permissions && <p role="alert" className="mt-1 text-xs text-red-600">{fieldErrors.permissions}</p>}
              {permissions.some((p) => ["payout.view", "payout.manage", "community.edit"].includes(p)) && (
                <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  ⚠ Sensitive permissions selected. This person will be able to see private data or take significant actions.
                </p>
              )}
            </div>

            <div>
              {scope === "event" && mode === "create" && (
                <label className="mb-2 flex cursor-pointer items-center gap-2 text-sm text-neutral-700">
                  <input
                    type="checkbox"
                    checked={autoExpire}
                    onChange={(e) => setAutoExpire(e.target.checked)}
                    disabled={saving}
                    className="h-4 w-4 accent-cluvo-primary"
                  />
                  Expire access automatically after the event
                </label>
              )}
              {!(scope === "event" && autoExpire && mode === "create") && (
                <div>
                  <label htmlFor="access-expiry" className="mb-1 block text-xs font-semibold text-neutral-700">
                    Access expires (optional)
                  </label>
                  <input
                    id="access-expiry"
                    type="datetime-local"
                    value={expiresAt}
                    onChange={(e) => {
                      setExpiresAt(e.target.value)
                      setFieldErrors((p) => ({ ...p, expiry: undefined }))
                    }}
                    disabled={saving}
                    aria-invalid={Boolean(fieldErrors.expiry)}
                    className={`chigzo-input w-full ${fieldErrors.expiry ? "border-red-400" : ""}`}
                  />
                  {expiresAt && (
                    <button
                      type="button"
                      onClick={() => setExpiresAt("")}
                      disabled={saving}
                      className="mt-1 text-[11px] font-medium text-neutral-500 hover:text-neutral-700"
                    >
                      Clear expiry
                    </button>
                  )}
                  {fieldErrors.expiry && <p role="alert" className="mt-1 text-xs text-red-600">{fieldErrors.expiry}</p>}
                </div>
              )}
            </div>

            <p className="rounded-lg bg-neutral-50 px-3 py-2 text-[11px] leading-relaxed text-neutral-500">
              ⓘ {OWNER_ONLY_NOTE}
            </p>
          </div>
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-neutral-100 px-5 py-3 sm:flex-row sm:justify-end">
          <button type="button" onClick={onClose} disabled={saving} className="chigzo-btn chigzo-btn-outline">
            Cancel
          </button>
          <button type="button" onClick={handleSubmit} disabled={saving} className="chigzo-btn chigzo-btn-primary disabled:opacity-50">
            {saving ? "Saving…" : mode === "create" ? "Add access" : "Save changes"}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useAuth } from "../../auth-context"
import { useAccess } from "../../access-context"
import { supabase } from "../../supabase"
import {
  PERMISSION_META,
  formatDateTime,
  formatRelativeTime,
  permissionLabelSummary,
  visiblePermissions,
  type AccessGrantListRow,
  type AccessGrantStatus,
  type EventSummary,
  type LegacyTeamRow,
  type PermissionId,
} from "../../lib/access"
import {
  AccessApiError,
  listAccessGrants,
  revokeAccess,
} from "../../lib/access-api"
import AccessGrantForm from "./access-grant-form"
import AccessActivityTab from "./access-activity-tab"

interface Props {
  communityId: string
}

type PeopleFilter = "all" | AccessGrantStatus

const STATUS_STYLES: Record<AccessGrantStatus, string> = {
  active: "bg-green-100 text-green-700",
  pending: "bg-amber-100 text-amber-800",
  expired: "bg-neutral-100 text-neutral-600",
  revoked: "bg-red-50 text-red-600",
}

const STATUS_LABELS: Record<AccessGrantStatus, string> = {
  active: "Active",
  pending: "Pending",
  expired: "Expired",
  revoked: "Revoked",
}

function statusDot(status: AccessGrantStatus): ReactNode {
  const color = status === "active" ? "bg-green-500" : status === "pending" ? "bg-amber-500" : status === "expired" ? "bg-neutral-400" : "bg-red-400"
  return <span className={`inline-block h-1.5 w-1.5 rounded-full ${color}`} aria-hidden="true" />
}

function personName(
  profile: { first_name: string | null; last_name: string | null; username: string | null } | null,
  fallbackEmail?: string,
): string {
  if (profile) {
    const full = [profile.first_name, profile.last_name].filter(Boolean).join(" ").trim()
    if (full) return full
    if (profile.username) return `@${profile.username}`
  }
  return fallbackEmail ?? "Unknown"
}

export default function AccessPage({ communityId }: Props) {
  const { user } = useAuth()
  const { activeRelation, refresh: refreshAccess } = useAccess()
  const isOwner = activeRelation?.kind === "owner"
  const [tab, setTab] = useState<"people" | "activity">(() => {
    try {
      return new URLSearchParams(window.location.search).get("tab") === "activity" ? "activity" : "people"
    } catch {
      return "people"
    }
  })
  const [peopleFilter, setPeopleFilter] = useState<PeopleFilter>("all")
  const [grants, setGrants] = useState<AccessGrantListRow[]>([])
  const [legacyTeam, setLegacyTeam] = useState<LegacyTeamRow[]>([])
  const [events, setEvents] = useState<EventSummary[]>([])
  const [eventsError, setEventsError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [form, setForm] = useState<{ mode: "create" | "edit"; grant?: AccessGrantListRow } | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [activityKey, setActivityKey] = useState(0)
  const [actorFilter, setActorFilter] = useState<string | null>(null)

  const setTabWithUrl = useCallback((next: "people" | "activity") => {
    setTab(next)
    try {
      const url = new URL(window.location.href)
      if (next === "activity") url.searchParams.set("tab", "activity")
      else url.searchParams.delete("tab")
      history.replaceState({}, "", url.pathname + url.search)
    } catch {
      // ignore
    }
  }, [])

  const loadGrants = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await listAccessGrants(communityId)
      setGrants(res.grants)
      setLegacyTeam(res.legacy_team)
    } catch (err) {
      setError(err instanceof AccessApiError ? err.message : "Could not load access list. Try again.")
    } finally {
      setLoading(false)
    }
  }, [communityId])

  useEffect(() => {
    void loadGrants()
  }, [loadGrants, refreshKey])

  useEffect(() => {
    let alive = true
    setEventsError(null)
    supabase
      .from("events")
      .select("id, title, start_date, end_date, status")
      .eq("community_id", communityId)
      .is("deleted_at", null)
      .order("start_date", { ascending: false })
      .then(({ data, error: evErr }) => {
        if (!alive) return
        if (evErr) setEventsError("Could not load events for access scopes.")
        else setEvents((data ?? []) as EventSummary[])
      })
    return () => { alive = false }
  }, [communityId])

  const eventById = useMemo(() => new Map(events.map((e) => [e.id, e])), [events])

  const counts = useMemo(() => {
    const base: Record<PeopleFilter, number> = { all: grants.length, active: 0, pending: 0, expired: 0, revoked: 0 }
    for (const g of grants) base[g.status] += 1
    return base
  }, [grants])

  const filteredGrants = useMemo(
    () => (peopleFilter === "all" ? grants : grants.filter((g) => g.status === peopleFilter)),
    [grants, peopleFilter],
  )

  const peopleOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; email?: string | null }>()
    if (user?.id) {
      map.set(user.id, {
        id: user.id,
        label: [user.user_metadata?.first_name, user.user_metadata?.last_name].filter(Boolean).join(" ").trim() || user.email || "Owner",
        email: user.email,
      })
    }
    for (const g of grants) {
      if (!g.user_id) continue
      map.set(g.user_id, {
        id: g.user_id,
        label: personName(g.profile, g.email),
        email: g.email,
      })
    }
    for (const m of legacyTeam) {
      map.set(m.user_id, {
        id: m.user_id,
        label: personName(m.profile),
      })
    }
    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label))
  }, [grants, legacyTeam, user])

  const handleRevoke = async (grant: AccessGrantListRow) => {
    setRevokingId(grant.id)
    setActionError(null)
    try {
      await revokeAccess(communityId, grant.id)
      setConfirmRevokeId(null)
      setRefreshKey((k) => k + 1)
      setActivityKey((k) => k + 1)
      await refreshAccess()
    } catch (err) {
      setActionError(err instanceof AccessApiError ? err.message : "Could not revoke access. Try again.")
    } finally {
      setRevokingId(null)
    }
  }

  const openPersonActivity = (actorId: string) => {
    setActorFilter(actorId)
    setTabWithUrl("activity")
  }

  if (!isOwner) {
    return (
      <div className="chigzo-card p-6 text-center">
        <h2 className="font-display text-lg font-bold text-cluvo-primary">Team &amp; Access</h2>
        <p className="mt-1 text-sm text-neutral-600">Only the community owner can manage access.</p>
      </div>
    )
  }

  return (
    <div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-cluvo-primary">Team &amp; Access</h2>
          <p className="mt-1 text-sm text-neutral-500">Control who can help run this community and see what they&apos;ve done.</p>
        </div>
        <button
          type="button"
          onClick={() => { setActionError(null); setForm({ mode: "create" }) }}
          className="chigzo-btn chigzo-btn-primary shrink-0"
        >
          + Add access
        </button>
      </div>

      {eventsError && (
        <p role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {eventsError}
        </p>
      )}

      <div role="tablist" aria-label="Team and access sections" className="mt-4 flex gap-1 border-b border-neutral-200">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "people"}
          onClick={() => setTabWithUrl("people")}
          className={`-mb-px border-b-2 px-3 py-2.5 text-sm font-semibold transition ${tab === "people" ? "border-cluvo-primary text-cluvo-primary" : "border-transparent text-neutral-500 hover:text-neutral-700"}`}
        >
          People ({counts.all})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "activity"}
          onClick={() => setTabWithUrl("activity")}
          className={`-mb-px border-b-2 px-3 py-2.5 text-sm font-semibold transition ${tab === "activity" ? "border-cluvo-primary text-cluvo-primary" : "border-transparent text-neutral-500 hover:text-neutral-700"}`}
        >
          Activity
        </button>
      </div>

      {tab === "people" && (
        <div className="mt-4" role="tabpanel" aria-label="People">
          {actionError && (
            <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
              {actionError}
            </div>
          )}

          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter access by status">
            {(["all", "active", "pending", "expired", "revoked"] as PeopleFilter[]).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={peopleFilter === f}
                onClick={() => setPeopleFilter(f)}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                  peopleFilter === f
                    ? "bg-cluvo-primary text-white"
                    : "bg-white text-neutral-600 ring-1 ring-neutral-200 hover:bg-neutral-50"
                }`}
              >
                {f === "all" ? "All" : STATUS_LABELS[f]} ({counts[f]})
              </button>
            ))}
          </div>

          {loading && (
            <div className="chigzo-card mt-4 space-y-3 p-5" aria-busy="true">
              {[1, 2, 3].map((i) => (
                <div key={i} className="animate-pulse space-y-2">
                  <div className="h-4 w-1/2 rounded bg-neutral-100" />
                  <div className="h-3 w-1/3 rounded bg-neutral-100" />
                </div>
              ))}
            </div>
          )}

          {!loading && error && (
            <div role="alert" className="chigzo-card mt-4 p-6 text-center">
              <p className="text-sm text-red-600">{error}</p>
              <button
                type="button"
                onClick={() => setRefreshKey((k) => k + 1)}
                className="chigzo-btn chigzo-btn-primary mt-4"
              >
                Try again
              </button>
            </div>
          )}

          {!loading && !error && (
            <>
              {/* Owner row always first */}
              <div className="chigzo-card mt-4 flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-neutral-800">{user?.email ?? "Community owner"}</p>
                  <p className="text-xs text-neutral-500">Owner · All features — cannot be changed</p>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-cluvo-soft px-2.5 py-0.5 text-xs font-semibold text-cluvo-primary">
                  Owner
                </span>
              </div>

              {legacyTeam.length > 0 && (
                <div className="chigzo-card mt-3 overflow-hidden">
                  <div className="border-b border-neutral-100 px-4 py-2.5 text-[11px] font-bold uppercase tracking-wide text-neutral-400">
                    Legacy team members (full access)
                  </div>
                  {legacyTeam.map((m) => (
                    <div key={m.user_id} className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-100 px-4 py-3 last:border-b-0">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-neutral-800">{personName(m.profile)}</p>
                        <p className="text-xs text-neutral-500">{m.role} · joined {formatDateTime(m.joined_at)}</p>
                      </div>
                      <span className="rounded-full bg-neutral-100 px-2.5 py-0.5 text-xs font-medium text-neutral-600">Legacy {m.role}</span>
                    </div>
                  ))}
                </div>
              )}

              {filteredGrants.length === 0 ? (
                <div className="chigzo-card mt-4 p-8 text-center">
                  {grants.length === 0 ? (
                    <>
                      <p className="text-sm text-neutral-600">No one else has access yet.</p>
                      <p className="mt-1 text-xs text-neutral-400">
                        Add a bouncer for one event, or a teammate to help manage your community.
                      </p>
                      <button
                        type="button"
                        onClick={() => setForm({ mode: "create" })}
                        className="chigzo-btn chigzo-btn-primary mt-4"
                      >
                        + Add access
                      </button>
                    </>
                  ) : (
                    <>
                      <p className="text-sm text-neutral-600">No access grants match this filter.</p>
                      <button
                        type="button"
                        onClick={() => setPeopleFilter("all")}
                        className="mt-2 text-xs font-semibold text-cluvo-primary hover:underline"
                      >
                        Clear filter
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <>
                  {/* Desktop table */}
                  <div className="chigzo-card mt-4 hidden overflow-x-auto md:block">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-neutral-200 bg-neutral-50">
                          <th className="px-4 py-3 font-medium text-neutral-600">Person</th>
                          <th className="px-4 py-3 font-medium text-neutral-600">Access</th>
                          <th className="px-4 py-3 font-medium text-neutral-600">Permissions</th>
                          <th className="px-4 py-3 font-medium text-neutral-600">Status</th>
                          <th className="px-4 py-3 text-right font-medium text-neutral-600">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredGrants.map((grant) => {
                          const event = grant.event_id ? eventById.get(grant.event_id) : null
                          const scopeLabel = grant.event_id
                            ? `Event · ${event?.title ?? "Removed event"}`
                            : "Whole community"
                          const active = grant.status === "active" || grant.status === "pending"
                          const grantPermissions = visiblePermissions(grant.permissions)
                          return (
                            <tr key={grant.id} className="border-b border-neutral-100 align-top last:border-b-0">
                              <td className="px-4 py-3">
                                <p className="font-semibold text-neutral-800 break-all">{grant.email}</p>
                                {grant.profile && (
                                  <p className="mt-0.5 text-xs text-neutral-500">{personName(grant.profile)}</p>
                                )}
                                {grant.status === "pending" && (
                                  <p className="mt-1 text-xs text-amber-700">Waiting for signup/login with this email</p>
                                )}
                                {grant.last_active_at && (
                                  <p className="mt-1 text-[11px] text-neutral-400">Last active {formatRelativeTime(grant.last_active_at)}</p>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                <p className="text-neutral-700">{scopeLabel}</p>
                                {grant.expires_at && (
                                  <p className="mt-1 text-[11px] text-neutral-400">
                                    {grant.status === "expired" ? "Expired" : "Expires"} {formatDateTime(grant.expires_at)}
                                  </p>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                <div className="flex max-w-[240px] flex-wrap gap-1">
                                  {grantPermissions.slice(0, 4).map((p) => (
                                    <span
                                      key={p}
                                      title={PERMISSION_META[p as PermissionId]?.description}
                                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                        PERMISSION_META[p as PermissionId]?.sensitive
                                          ? "bg-amber-50 text-amber-800"
                                          : "bg-neutral-100 text-neutral-600"
                                      }`}
                                    >
                                      {PERMISSION_META[p as PermissionId]?.sensitive ? "⚠ " : ""}
                                      {PERMISSION_META[p as PermissionId]?.label ?? p}
                                    </span>
                                  ))}
                                  {grantPermissions.length > 4 && (
                                    <span
                                      title={permissionLabelSummary(grantPermissions)}
                                      className="rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-500"
                                    >
                                      +{grantPermissions.length - 4}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-4 py-3">
                                <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${STATUS_STYLES[grant.status]}`}>
                                  {statusDot(grant.status)}
                                  {STATUS_LABELS[grant.status]}
                                </span>
                              </td>
                              <td className="px-4 py-3">
                                <div className="flex flex-wrap items-center justify-end gap-2">
                                  {active && (
                                    <button
                                      type="button"
                                      onClick={() => { setActionError(null); setForm({ mode: "edit", grant }) }}
                                      className="text-xs font-medium text-cluvo-primary hover:underline"
                                    >
                                      Edit
                                    </button>
                                  )}
                                  {grant.user_id && (
                                    <button
                                      type="button"
                                      onClick={() => openPersonActivity(grant.user_id!)}
                                      className="text-xs font-medium text-neutral-600 hover:text-cluvo-primary"
                                    >
                                      Activity
                                    </button>
                                  )}
                                  {active && (
                                    confirmRevokeId === grant.id ? (
                                      <span className="inline-flex items-center gap-1.5">
                                        <button
                                          type="button"
                                          disabled={revokingId === grant.id}
                                          onClick={() => void handleRevoke(grant)}
                                          className="rounded bg-red-500 px-2 py-1 text-[11px] font-semibold text-white hover:bg-red-600 disabled:opacity-50"
                                        >
                                          {revokingId === grant.id ? "…" : grant.status === "pending" ? "Remove" : "Yes, revoke"}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmRevokeId(null)}
                                          className="rounded bg-neutral-200 px-2 py-1 text-[11px] font-semibold text-neutral-600"
                                        >
                                          Cancel
                                        </button>
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmRevokeId(grant.id)}
                                        className="text-xs font-medium text-red-500 hover:text-red-700"
                                      >
                                        {grant.status === "pending" ? "Remove" : "Revoke"}
                                      </button>
                                    )
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile cards */}
                  <div className="mt-4 space-y-3 md:hidden">
                    {filteredGrants.map((grant) => {
                      const event = grant.event_id ? eventById.get(grant.event_id) : null
                      const scopeLabel = grant.event_id
                        ? `Event · ${event?.title ?? "Removed event"}`
                        : "Whole community"
                      const active = grant.status === "active" || grant.status === "pending"
                      const grantPermissions = visiblePermissions(grant.permissions)
                      return (
                        <div key={grant.id} className="chigzo-card p-4">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="break-all text-sm font-semibold text-neutral-800">{grant.email}</p>
                              {grant.profile && <p className="mt-0.5 text-xs text-neutral-500">{personName(grant.profile)}</p>}
                            </div>
                            <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLES[grant.status]}`}>
                              {STATUS_LABELS[grant.status]}
                            </span>
                          </div>
                          <p className="mt-2 text-xs text-neutral-600">{scopeLabel}</p>
                          {grant.status === "pending" && (
                            <p className="mt-1 text-xs text-amber-700">Waiting for signup/login with this email</p>
                          )}
                          {grant.expires_at && (
                            <p className="mt-1 text-[11px] text-neutral-400">
                              {grant.status === "expired" ? "Expired" : "Expires"} {formatDateTime(grant.expires_at)}
                            </p>
                          )}
                          <p className="mt-2 text-xs text-neutral-600">{permissionLabelSummary(grantPermissions)}</p>
                          {grant.last_active_at && (
                            <p className="mt-1 text-[11px] text-neutral-400">Last active {formatRelativeTime(grant.last_active_at)}</p>
                          )}
                          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-neutral-100 pt-2.5">
                            {active && (
                              <button
                                type="button"
                                onClick={() => { setActionError(null); setForm({ mode: "edit", grant }) }}
                                className="text-xs font-semibold text-cluvo-primary"
                              >
                                Edit
                              </button>
                            )}
                            {grant.user_id && (
                              <button
                                type="button"
                                onClick={() => openPersonActivity(grant.user_id!)}
                                className="text-xs font-medium text-neutral-600"
                              >
                                Activity
                              </button>
                            )}
                            {active && (
                              confirmRevokeId === grant.id ? (
                                <span className="ml-auto inline-flex items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={revokingId === grant.id}
                                    onClick={() => void handleRevoke(grant)}
                                    className="rounded bg-red-500 px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50"
                                  >
                                    {revokingId === grant.id ? "…" : "Confirm"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRevokeId(null)}
                                    className="rounded bg-neutral-200 px-2.5 py-1 text-xs font-semibold text-neutral-600"
                                  >
                                    Cancel
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmRevokeId(grant.id)}
                                  className="ml-auto text-xs font-medium text-red-500"
                                >
                                  {grant.status === "pending" ? "Remove" : "Revoke"}
                                </button>
                              )
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {tab === "activity" && (
        <div className="mt-4" role="tabpanel" aria-label="Activity">
          <AccessActivityTab
            communityId={communityId}
            people={peopleOptions}
            actorFilter={actorFilter}
            onActorFilterChange={setActorFilter}
            refreshKey={activityKey}
          />
        </div>
      )}

      {form && (
        <AccessGrantForm
          mode={form.mode}
          communityId={communityId}
          events={events}
          grant={form.grant}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null)
            setRefreshKey((k) => k + 1)
            setActivityKey((k) => k + 1)
            void refreshAccess()
          }}
        />
      )}
    </div>
  )
}

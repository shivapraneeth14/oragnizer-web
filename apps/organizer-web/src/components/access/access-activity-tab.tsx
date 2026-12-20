import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useAuth } from "../../auth-context"
import {
  ACTION_META,
  ACTIVITY_GROUPS,
  PERMISSION_META,
  RETIRED_PERMISSION_LABELS,
  formatDateTime,
  formatTime,
  type ActivityRow,
  type PermissionId,
} from "../../lib/access"
import { AccessApiError, fetchOrganizerActivity } from "../../lib/access-api"

interface PersonOption {
  id: string
  label: string
  email?: string | null
}

interface Props {
  communityId: string
  people: PersonOption[]
  actorFilter: string | null
  onActorFilterChange: (actorId: string | null) => void
  refreshKey: number
}

type RangeKey = "today" | "7d" | "30d" | "all"

function rangeFrom(key: RangeKey): string | undefined {
  if (key === "all") return undefined
  const d = new Date()
  if (key === "today") {
    d.setHours(0, 0, 0, 0)
  } else if (key === "7d") {
    d.setDate(d.getDate() - 7)
  } else {
    d.setDate(d.getDate() - 30)
  }
  return d.toISOString()
}

function dayLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return "Unknown date"
  const today = new Date()
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  if (startOfDay === startOfToday) return "Today"
  if (startOfDay === startOfToday - 86_400_000) return "Yesterday"
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
}

function actorLabel(row: ActivityRow, currentUserId: string | undefined): string {
  if (row.actor_id && row.actor_id === currentUserId) return "You"
  if (row.actor) {
    const full = [row.actor.first_name, row.actor.last_name].filter(Boolean).join(" ").trim()
    if (full) return full
    if (row.actor.username) return `@${row.actor.username}`
  }
  return "System"
}

function formatDetailValue(key: string, value: unknown): string {
  if (key === "permissions" && Array.isArray(value)) {
    return value
      .map((p) => PERMISSION_META[p as PermissionId]?.label ?? RETIRED_PERMISSION_LABELS[String(p)] ?? String(p))
      .join(", ")
  }
  if (key === "from" || key === "to") return String(value ?? "—")
  if (value === null || value === undefined || value === "") return "—"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export default function AccessActivityTab({ communityId, people, actorFilter, onActorFilterChange, refreshKey }: Props) {
  const { user } = useAuth()
  const [group, setGroup] = useState("all")
  const [range, setRange] = useState<RangeKey>("30d")
  const [items, setItems] = useState<ActivityRow[]>([])
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const requestIdRef = useRef(0)

  const fetchPage = useCallback(async (offset: number, append: boolean) => {
    const requestId = ++requestIdRef.current
    if (append) setLoadingMore(true)
    else setLoading(true)
    setError(null)
    try {
      const res = await fetchOrganizerActivity({
        community_id: communityId,
        actor_id: actorFilter ?? undefined,
        group: group === "all" ? undefined : group,
        from: rangeFrom(range),
        limit: 50,
        offset,
      })
      if (requestId !== requestIdRef.current) return
      setCount(res.count)
      setItems((prev) => (append ? [...prev, ...res.items] : res.items))
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      setError(err instanceof AccessApiError ? err.message : "Could not load activity. Try again.")
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [communityId, actorFilter, group, range])

  useEffect(() => {
    setItems([])
    setExpandedId(null)
    void fetchPage(0, false)
    return () => {
      requestIdRef.current += 1
    }
  }, [fetchPage, refreshKey])

  const grouped = useMemo(() => {
    const groups: Array<{ label: string; rows: ActivityRow[] }> = []
    for (const item of items) {
      const label = dayLabel(item.created_at)
      const last = groups[groups.length - 1]
      if (last && last.label === label) last.rows.push(item)
      else groups.push({ label, rows: [item] })
    }
    return groups
  }, [items])

  const activePerson = actorFilter ? people.find((p) => p.id === actorFilter) : null

  return (
    <div>
      {actorFilter && (
        <div className="chigzo-card mb-4 flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-wide text-neutral-400">Activity for</p>
            <p className="truncate text-sm font-semibold text-neutral-800">{activePerson?.label ?? "Team member"}</p>
            {activePerson?.email && <p className="truncate text-xs text-neutral-500">{activePerson.email}</p>}
          </div>
          <button
            type="button"
            onClick={() => onActorFilterChange(null)}
            className="chigzo-btn chigzo-btn-outline text-xs"
          >
            ← All activity
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div>
          <label htmlFor="activity-person-filter" className="sr-only">Person</label>
          <select
            id="activity-person-filter"
            value={actorFilter ?? ""}
            onChange={(e) => onActorFilterChange(e.target.value || null)}
            className="chigzo-input w-full"
          >
            <option value="">All people</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="activity-group-filter" className="sr-only">Action type</label>
          <select
            id="activity-group-filter"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            className="chigzo-input w-full"
          >
            {ACTIVITY_GROUPS.map((g) => (
              <option key={g.id} value={g.id}>{g.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="activity-range-filter" className="sr-only">Date range</label>
          <select
            id="activity-range-filter"
            value={range}
            onChange={(e) => setRange(e.target.value as RangeKey)}
            className="chigzo-input w-full"
          >
            <option value="today">Today</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="all">All time</option>
          </select>
        </div>
      </div>

      <div className="mt-4">
        {loading && (
          <div className="chigzo-card space-y-3 p-5" aria-busy="true">
            {[1, 2, 3].map((i) => (
              <div key={i} className="animate-pulse space-y-2">
                <div className="h-4 w-2/3 rounded bg-neutral-100" />
                <div className="h-3 w-1/3 rounded bg-neutral-100" />
              </div>
            ))}
          </div>
        )}

        {!loading && error && (
          <div role="alert" className="chigzo-card p-6 text-center">
            <p className="text-sm text-red-600">{error}</p>
            <button
              type="button"
              onClick={() => void fetchPage(0, false)}
              className="chigzo-btn chigzo-btn-primary mt-4"
            >
              Try again
            </button>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="chigzo-card p-8 text-center">
            <p className="text-sm text-neutral-600">
              {group !== "all" || range !== "30d" || actorFilter
                ? "No activity matches these filters."
                : "Nothing has happened yet."}
            </p>
            <p className="mt-1 text-xs text-neutral-400">
              Actions by you and your team will appear here.
            </p>
            {(group !== "all" || range !== "30d" || actorFilter) && (
              <button
                type="button"
                onClick={() => {
                  setGroup("all")
                  setRange("30d")
                  onActorFilterChange(null)
                }}
                className="mt-3 text-xs font-semibold text-cluvo-primary hover:underline"
              >
                Clear filters
              </button>
            )}
          </div>
        )}

        {!loading && !error && grouped.map((day) => (
          <section key={day.label} className="mt-5 first:mt-0">
            <h4 className="mb-2 px-1 text-[11px] font-bold uppercase tracking-wide text-neutral-400">{day.label}</h4>
            <div className="chigzo-card divide-y divide-neutral-100 overflow-hidden">
              {day.rows.map((row) => {
                const meta = ACTION_META[row.action] ?? { icon: "•", label: row.action, group: "other" }
                const expanded = expandedId === row.id
                const detailEntries = Object.entries(row.details ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "")
                return (
                  <div key={row.id} className="px-4 py-3.5">
                    <button
                      type="button"
                      onClick={() => setExpandedId(expanded ? null : row.id)}
                      aria-expanded={expanded}
                      className="flex w-full items-start gap-3 text-left"
                    >
                      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-base" aria-hidden="true">
                        {meta.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                          <span className="text-sm font-medium text-neutral-800">{row.summary}</span>
                          <span className="shrink-0 text-xs text-neutral-400">{formatTime(row.created_at)}</span>
                        </span>
                        <span className="mt-0.5 block text-xs text-neutral-500">
                          {meta.label} · by {actorLabel(row, user?.id)}
                        </span>
                      </span>
                      <span className="mt-0.5 shrink-0 text-xs text-neutral-400" aria-hidden="true">{expanded ? "▴" : "▾"}</span>
                    </button>
                    {expanded && (
                      <dl className="mt-3 ml-11 grid grid-cols-1 gap-x-4 gap-y-1.5 rounded-lg bg-neutral-50 px-3 py-2.5 text-xs sm:grid-cols-[120px_1fr]">
                        <dt className="text-neutral-500">Time</dt>
                        <dd className="text-neutral-700">{formatDateTime(row.created_at)}</dd>
                        <dt className="text-neutral-500">Actor</dt>
                        <dd className="text-neutral-700">{actorLabel(row, user?.id)}</dd>
                        {detailEntries.map(([key, value]) => (
                          <div key={key} className="contents">
                            <dt className="capitalize text-neutral-500">{key.replace(/_/g, " ")}</dt>
                            <dd className="break-words text-neutral-700">{formatDetailValue(key, value)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        ))}

        {!loading && !error && items.length < count && (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => void fetchPage(items.length, true)}
              disabled={loadingMore}
              className="chigzo-btn chigzo-btn-outline disabled:opacity-50"
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

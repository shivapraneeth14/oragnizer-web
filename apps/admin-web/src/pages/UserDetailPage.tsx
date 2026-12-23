import { useCallback, useEffect, useState } from "react"
import { useParams, Link } from "react-router-dom"
import { supabase } from "../supabase"
import { fetchAdminProfiles, type AdminProfile } from "../lib/admin-profiles"
import DiscussionRestrictionsCard from "../components/DiscussionRestrictionsCard"
import { daysRemaining, deletionDueAt } from "../lib/deletion"
import { COMMUNITY_CLIENT_COLUMNS_SELECT, type Community, type CommunityMember, type Registration, type Event } from "shared"

export default function UserDetailPage() {
  const { id } = useParams<{ id: string }>()
  const [profile, setProfile] = useState<AdminProfile | null>(null)
  const [ownedCommunities, setOwnedCommunities] = useState<Community[]>([])
  const [memberships, setMemberships] = useState<(CommunityMember & { community_name?: string })[]>([])
  const [registrations, setRegistrations] = useState<(Registration & { event_title?: string })[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [confirmGrace, setConfirmGrace] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  const [actionError, setActionError] = useState("")
  // True account suspension (AUTH-9/10/12) — distinct from deletion.
  const [confirmSuspend, setConfirmSuspend] = useState(false)
  const [suspending, setSuspending] = useState(false)
  const [unsuspending, setUnsuspending] = useState(false)
  const [suspendReason, setSuspendReason] = useState("")
  const [suspendBlockers, setSuspendBlockers] = useState<Record<string, number> | null>(null)
  const [checkingEligibility, setCheckingEligibility] = useState(false)

  const loadProfile = useCallback(async () => {
    if (!id) return
    const adminProfiles = await fetchAdminProfiles(id)
    setProfile(adminProfiles[0] ?? null)
  }, [id])

  useEffect(() => {
    if (!id) return
    Promise.all([
      fetchAdminProfiles(id),
      supabase.from("communities").select(COMMUNITY_CLIENT_COLUMNS_SELECT).eq("owner_id", id).order("created_at", { ascending: false }),
      supabase.from("community_members").select("*, communities!inner(name)").eq("user_id", id).order("joined_at", { ascending: false }),
      supabase.from("event_attendees").select("*, events!inner(title)").eq("user_id", id).order("registered_at", { ascending: false }),
    ]).then(([adminProfiles, oRes, mRes, rRes]) => {
      setLoadFailed(Boolean(oRes.error || mRes.error || rRes.error))
      setProfile(adminProfiles[0] ?? null)
      setOwnedCommunities((oRes.data as unknown as Community[]) || [])
      setMemberships((mRes.data as any[] || []).map((m) => ({ ...m, community_name: m.communities?.name })))
      setRegistrations((rRes.data as any[] || []).map((r) => ({ ...r, event_title: r.events?.title })))
      setLoading(false)
    }, () => { setLoadFailed(true); setLoading(false) })
  }, [id])

  const handleScheduleDeletion = async () => {
    if (!id) return
    setScheduling(true)
    setActionError("")
    const { data: { session } } = await supabase.auth.getSession()
    const { supabaseFetch } = await import("../supabase-fetch")
    try {
      const res = await supabaseFetch("/functions/v1/admin-delete-user", session?.access_token, {
        user_id: id,
        mode: "grace",
      })
      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({}))
        setActionError(errorBody.error || `Request failed (${res.status}). Please try again.`)
        return
      }
      const result = await res.json()
      if (result.success) {
        setConfirmGrace(false)
        await loadProfile()
      } else {
        setActionError(result.error || "Something went wrong.")
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Request timed out. Please try again.")
    } finally {
      setScheduling(false)
    }
  }

  const handleRestore = async () => {
    if (!id) return
    setRestoring(true)
    setActionError("")
    const { data: { session } } = await supabase.auth.getSession()
    const { supabaseFetch } = await import("../supabase-fetch")
    try {
      const res = await supabaseFetch("/functions/v1/admin-undelete-user", session?.access_token, { user_id: id })
      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({}))
        setActionError(errorBody.error || `Request failed (${res.status}). Please try again.`)
        return
      }
      const result = await res.json()
      if (result.success) {
        await loadProfile()
      } else {
        setActionError(result.error || "Something went wrong.")
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Request timed out. Please try again.")
    } finally {
      setRestoring(false)
    }
  }

  const openSuspendModal = async () => {
    if (!id) return
    setActionError("")
    setSuspendReason("")
    setSuspendBlockers(null)
    setConfirmSuspend(true)
    setCheckingEligibility(true)
    try {
      const { data, error } = await supabase.rpc("can_suspend_user", { p_user_id: id })
      if (error) throw new Error(error.message)
      const blockers = (data?.blockers ?? {}) as Record<string, number>
      setSuspendBlockers(blockers)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not check eligibility.")
    } finally {
      setCheckingEligibility(false)
    }
  }

  const handleSuspend = async () => {
    if (!id) return
    setSuspending(true)
    setActionError("")
    try {
      const { data, error } = await supabase.rpc("admin_suspend_user", { p_target: id, p_reason: suspendReason.trim() })
      if (error) throw new Error(error.message)
      if (!data || data.ok === false) {
        if (data?.error === "suspension_blocked") setSuspendBlockers((data.blockers ?? {}) as Record<string, number>)
        setActionError(data?.message || data?.error || "Could not suspend the account.")
        return
      }
      setConfirmSuspend(false)
      await loadProfile()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Request failed. Please try again.")
    } finally {
      setSuspending(false)
    }
  }

  const handleUnsuspend = async () => {
    if (!id) return
    setUnsuspending(true)
    setActionError("")
    try {
      const { data, error } = await supabase.rpc("admin_restore_user", { p_target: id })
      if (error) throw new Error(error.message)
      if (!data || data.ok === false) {
        setActionError(data?.message || data?.error || "Could not restore the account.")
        return
      }
      await loadProfile()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Request failed. Please try again.")
    } finally {
      setUnsuspending(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  if (!profile) {
    return (
      <div className="rounded-xl border border-neutral-200 bg-white p-8 text-center">
        <p className="text-sm text-neutral-500">{loadFailed ? "This user could not be loaded. Refresh to try again." : "User not found."}</p>
        <Link to="/users" className="mt-2 inline-block text-sm font-medium text-cluvo-primary">Back to Users</Link>
      </div>
    )
  }

  const isDeleted = Boolean(profile.deleted_at)
  const isGrace = !isDeleted && Boolean(profile.deletion_grace_started_at)
  const isSuspended = Boolean(profile.suspended_at)

  return (
    <div className="space-y-6">
      <Link to="/users" className="text-sm text-neutral-500 hover:text-cluvo-primary">&larr; Back to Users</Link>
      {loadFailed && (
        <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">Some of this user's details could not be loaded. Refresh to try again.</div>
      )}

      <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <div className="flex min-w-0 items-center gap-4">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-cluvo-primary/20 text-lg font-bold text-cluvo-primary">
              {profile.email?.charAt(0).toUpperCase() || "U"}
            </div>
            <div className="min-w-0">
              <h3 className="text-xl font-semibold text-neutral-900">{profile.first_name} {profile.last_name}</h3>
              <p className="truncate text-sm text-neutral-500">{profile.email}</p>
              <p className="text-xs text-neutral-400">@{profile.username || "—"}</p>
            </div>
          </div>
          <div className="flex items-center gap-3 sm:ml-auto">
            {profile.is_admin && (
              <span className="rounded-full bg-cluvo-primary/10 px-3 py-1 text-xs font-medium text-cluvo-primary">Admin</span>
            )}
            {isSuspended && (
              <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-700">Suspended</span>
            )}
            {isDeleted && (
              <span className="rounded-full bg-red-50 px-3 py-1 text-xs font-medium text-red-600">Deleted</span>
            )}
            {isGrace && (
              <span className="rounded-full bg-orange-50 px-3 py-1 text-xs font-medium text-orange-600">
                Deletion scheduled · {daysRemaining(profile.deletion_grace_started_at!)}d left
              </span>
            )}
            {isDeleted || isGrace ? (
              <button
                onClick={handleRestore}
                disabled={restoring}
                className="rounded-lg bg-green-50 px-3 py-1.5 text-xs font-medium text-green-700 hover:bg-green-100 disabled:opacity-50"
              >
                {restoring ? "Restoring..." : isGrace ? "Cancel deletion" : "Restore"}
              </button>
            ) : (
              <>
                {!isGrace && (
                  <button
                    onClick={() => { setConfirmGrace(true); setActionError("") }}
                    className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50"
                  >
                    Schedule deletion
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        <div className="mt-4 text-sm text-neutral-500">
          Joined {new Date(profile.created_at).toLocaleDateString()}
          {isDeleted && (
            <span className="ml-2 text-red-600">· Deleted {new Date(profile.deleted_at!).toLocaleDateString()}</span>
          )}
          {isGrace && (
            <span className="ml-2 text-orange-600">
              · Deletion scheduled {new Date(profile.deletion_grace_started_at!).toLocaleDateString()} ·{" "}
              {daysRemaining(profile.deletion_grace_started_at!)} days left (purges{" "}
              {deletionDueAt(profile.deletion_grace_started_at!).toLocaleDateString()})
            </span>
          )}
        </div>
        {actionError && (
          <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{actionError}</div>
        )}
      </div>

      <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h4 className="text-sm font-semibold text-neutral-900">Account Suspension</h4>
            <p className="mt-1 text-xs text-neutral-500">
              Temporarily blocks sign-in and all restricted actions (organizer access, new bookings). Independent of deletion and reversible.
            </p>
            {isSuspended && (
              <p className="mt-2 text-xs text-amber-700">
                Suspended {new Date(profile.suspended_at!).toLocaleDateString()}
                {profile.suspension_reason ? ` · ${profile.suspension_reason}` : ""}
              </p>
            )}
          </div>
          <div className="shrink-0">
            {profile.is_admin ? (
              <span className="text-xs text-neutral-400">The administrator account cannot be suspended.</span>
            ) : isSuspended ? (
              <button
                onClick={handleUnsuspend}
                disabled={unsuspending}
                className="rounded-lg bg-green-50 px-3 py-1.5 text-xs font-medium text-green-700 hover:bg-green-100 disabled:opacity-50"
              >
                {unsuspending ? "Restoring..." : "Restore (unsuspend)"}
              </button>
            ) : (
              <button
                onClick={openSuspendModal}
                disabled={isDeleted}
                className="rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100 disabled:opacity-50"
              >
                Suspend account
              </button>
            )}
          </div>
        </div>
      </div>

      {id && <DiscussionRestrictionsCard userId={id} />}

      <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
        <h4 className="text-sm font-semibold text-neutral-900">Owned Communities ({ownedCommunities.length})</h4>
        {ownedCommunities.length === 0 ? (
          <p className="mt-3 text-sm text-neutral-500">No owned communities.</p>
        ) : (
          <div className="mt-3 space-y-2">
            {ownedCommunities.map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded-lg border border-neutral-100 px-4 py-3">
                <Link to={`/communities/${c.id}`} className="text-sm font-medium text-cluvo-primary hover:text-cluvo-primary-dark">{c.name}</Link>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
        <h4 className="text-sm font-semibold text-neutral-900">Memberships ({memberships.length})</h4>
        {memberships.length === 0 ? (
          <p className="mt-3 text-sm text-neutral-500">No memberships.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200">
                  <th className="px-3 py-2 font-medium text-neutral-600">Community</th>
                  <th className="px-3 py-2 font-medium text-neutral-600">Role</th>
                  <th className="px-3 py-2 font-medium text-neutral-600">Joined</th>
                </tr>
              </thead>
              <tbody>
                {memberships.map((m) => (
                  <tr key={`${m.community_id}-${m.user_id}`} className="border-b border-neutral-100">
                    <td className="px-3 py-2 text-sm font-medium text-cluvo-primary">{m.community_name || "—"}</td>
                    <td className="px-3 py-2">
                      <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600">{m.role}</span>
                    </td>
                    <td className="px-3 py-2 text-neutral-500">{new Date(m.joined_at).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
        <h4 className="text-sm font-semibold text-neutral-900">Event Registrations ({registrations.length})</h4>
        {registrations.length === 0 ? (
          <p className="mt-3 text-sm text-neutral-500">No registrations.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200">
                  <th className="px-3 py-2 font-medium text-neutral-600">Event</th>
                  <th className="px-3 py-2 font-medium text-neutral-600">Status</th>
                  <th className="px-3 py-2 font-medium text-neutral-600">Checked In</th>
                  <th className="px-3 py-2 font-medium text-neutral-600">Registered</th>
                </tr>
              </thead>
              <tbody>
                {registrations.map((r) => (
                  <tr key={r.id} className="border-b border-neutral-100">
                    <td className="px-3 py-2 text-sm text-neutral-700">{r.event_title || "—"}</td>
                    <td className="px-3 py-2">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                        r.status === "confirmed" ? "bg-green-100 text-green-700" :
                        r.status === "cancelled" ? "bg-red-100 text-red-700" :
                        "bg-yellow-100 text-yellow-700"
                      }`}>{r.status}</span>
                    </td>
                    <td className="px-3 py-2 text-neutral-500">{r.checked_in ? "Yes" : "No"}</td>
                    <td className="px-3 py-2 text-neutral-500">{new Date(r.registered_at).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {confirmGrace && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl bg-white p-5 shadow-strong sm:p-6">
            <h4 className="text-sm font-semibold text-neutral-900">Schedule Account Deletion</h4>
            <p className="mt-2 text-sm text-neutral-500">
              Schedule {profile.first_name} {profile.last_name} ({profile.email}) for permanent deletion.
              They have a 30-day grace period and can still log in to cancel. After 30 days their profile
              and personal content are permanently deleted; financial records are retained unlinked.
            </p>
            <p className="mt-2 text-xs text-orange-600">
              This is irreversible once the grace period expires. For a reversible block, use Suspend instead.
            </p>
            {actionError && (
              <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{actionError}</div>
            )}
            <div className="mt-4 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                onClick={() => setConfirmGrace(false)}
                disabled={scheduling}
                className="w-full rounded-lg border border-neutral-200 px-4 py-2 text-sm text-neutral-600 hover:bg-neutral-50 sm:w-auto"
              >
                Cancel
              </button>
              <button
                onClick={handleScheduleDeletion}
                disabled={scheduling}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm text-white hover:bg-red-700 disabled:opacity-50 sm:w-auto"
              >
                {scheduling ? "Scheduling..." : "Schedule deletion"}
              </button>
            </div>
          </div>
        </div>
      )}
      {confirmSuspend && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl bg-white p-5 shadow-strong sm:p-6">
            <h4 className="text-sm font-semibold text-neutral-900">Suspend Account</h4>
            <p className="mt-2 text-sm text-neutral-500">
              Suspend {profile.first_name} {profile.last_name} ({profile.email})? They will be blocked from signing in and from all restricted actions until restored. This does not delete the account.
            </p>

            {checkingEligibility ? (
              <p className="mt-3 text-xs text-neutral-500">Checking eligibility…</p>
            ) : suspendBlockers && Object.keys(suspendBlockers).length > 0 ? (
              <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                <p className="font-medium">Cannot suspend — the account has active obligations:</p>
                <ul className="mt-1 list-disc pl-4">
                  {Object.entries(suspendBlockers).map(([k, v]) => (
                    <li key={k}>{k.replace(/_/g, " ")}: {v}</li>
                  ))}
                </ul>
                <p className="mt-1">Resolve these before suspending.</p>
              </div>
            ) : (
              <div className="mt-3">
                <label className="block text-xs font-medium text-neutral-600">Reason (required, min 5 chars)</label>
                <textarea
                  value={suspendReason}
                  onChange={(e) => setSuspendReason(e.target.value)}
                  rows={2}
                  placeholder="e.g. policy violation report #1234"
                  className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm focus:border-cluvo-primary focus:outline-none"
                />
              </div>
            )}

            {actionError && (
              <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{actionError}</div>
            )}
            <div className="mt-4 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                onClick={() => setConfirmSuspend(false)}
                disabled={suspending}
                className="w-full rounded-lg border border-neutral-200 px-4 py-2 text-sm text-neutral-600 hover:bg-neutral-50 sm:w-auto"
              >
                Cancel
              </button>
              <button
                onClick={handleSuspend}
                disabled={suspending || checkingEligibility || suspendReason.trim().length < 5 || (!!suspendBlockers && Object.keys(suspendBlockers).length > 0)}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm text-white hover:bg-amber-700 disabled:opacity-50 sm:w-auto"
              >
                {suspending ? "Suspending…" : "Suspend"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

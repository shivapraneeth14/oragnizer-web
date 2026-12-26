import { useCallback, useEffect, useState } from "react"
import { supabase } from "../supabase"

interface Restriction {
  id: string
  event_id: string | null
  reason: string | null
  expires_at: string | null
  placed_by_admin: boolean
  communities: { name: string } | null
}

/** Active discussion restrictions of one person. A restriction placed here can only be lifted here. */
export default function DiscussionRestrictionsCard({ userId }: { userId: string }) {
  const [items, setItems] = useState<Restriction[]>([])
  const [liftingId, setLiftingId] = useState<string | null>(null)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from("discussion_bans")
      .select("id, event_id, reason, expires_at, placed_by_admin, communities(name)")
      .eq("user_id", userId)
      .is("lifted_at", null)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .order("created_at", { ascending: false })
    if (error) setError("Discussion restrictions could not be loaded.")
    else setItems((data ?? []) as unknown as Restriction[])
  }, [userId])

  useEffect(() => { void load() }, [load])

  const lift = async (id: string) => {
    setLiftingId(id)
    setError("")
    const { error } = await supabase.rpc("lift_discussion_ban", { p_ban_id: id })
    if (error) setError("The restriction was not lifted. Please try again.")
    await load()
    setLiftingId(null)
  }

  if (items.length === 0 && !error) return null
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-soft sm:p-6">
      <h4 className="text-sm font-semibold text-neutral-900">Discussion restrictions ({items.length})</h4>
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
      <div className="mt-3 space-y-2">
        {items.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-100 px-4 py-3 text-sm">
            <div className="min-w-0">
              <p className="font-medium text-neutral-800">
                {r.communities?.name ?? "Community"} · {r.event_id ? "one event" : "whole community"}
              </p>
              <p className="text-xs text-neutral-500">
                {r.placed_by_admin ? "Placed by Chigzo" : "Placed by the organizer"} ·{" "}
                {r.expires_at ? `until ${new Date(r.expires_at).toLocaleString()}` : "until lifted"}
                {r.reason ? ` · ${r.reason}` : ""}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void lift(r.id)}
              disabled={liftingId !== null}
              className="rounded-lg bg-neutral-100 px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-200 disabled:opacity-50"
            >
              {liftingId === r.id ? "Lifting..." : "Lift restriction"}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

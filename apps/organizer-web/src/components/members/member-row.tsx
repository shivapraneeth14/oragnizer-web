import { useState } from "react"
import { useOptionalAccess } from "../../access-context"

interface Member {
  user_id: string
  role: string
  joined_at: string
  email: string | null
  username: string | null
  first_name: string | null
  last_name: string | null
}

interface Props {
  member: Member
  currentUserId: string
  communityId: string
  onRemoved: () => void
  card?: boolean
}

export default function MemberRow({ member, currentUserId, communityId, onRemoved, card }: Props) {
  const [removing, setRemoving] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const access = useOptionalAccess()
  const canManage = access ? access.can("members.manage") : true
  const isOwner = member.role === "OWNER"
  const isSelf = member.user_id === currentUserId

  const handleRemove = async () => {
    setRemoving(true)
    setError(null)
    try {
      const token = (await import("../../supabase")).supabase.auth.getSession()
      const accessToken = (await token).data.session?.access_token
      if (!accessToken) {
        setError("Your session expired. Please sign in again.")
        return
      }

      const { supabaseFetch } = await import("../../supabase-fetch")
      const res = await supabaseFetch("/functions/v1/remove-member", accessToken,
        { community_id: communityId, user_id: member.user_id })
      const data = await res.json()
      if (!res.ok) {
        setError(data.error || "Failed to remove member")
      } else {
        onRemoved()
      }
    } catch {
      setError("Something went wrong. Please try again.")
    } finally {
      setRemoving(false)
      setConfirm(false)
    }
  }

  const fullName = [member.first_name, member.last_name].filter(Boolean).join(" ").trim()
  const username = member.username?.trim()
  // Order: username handle → real name → Unknown. Email is deliberately not
  // used as a display fallback here.
  const displayName = username ? `@${username}` : fullName || "Unknown"
  const initial = (username || fullName || "?")[0].toUpperCase()
  const joined = new Date(member.joined_at).toLocaleDateString()

  const rolePill = (
    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${
      isOwner ? "bg-cluvo-soft text-cluvo-primary" : "bg-neutral-100 text-neutral-600"
    }`}>
      {member.role}
    </span>
  )

  const removeControl = canManage && !isOwner && !isSelf ? (
    confirm ? (
      <div className="flex items-center justify-end gap-2">
        <span className="text-xs text-red-600">Remove?</span>
        <button
          type="button"
          onClick={handleRemove}
          disabled={removing}
          className="rounded bg-red-500 px-2 py-1 text-xs font-medium text-white hover:bg-red-600 disabled:opacity-50"
        >
          {removing ? "..." : "Yes"}
        </button>
        <button
          type="button"
          onClick={() => setConfirm(false)}
          className="rounded bg-neutral-200 px-2 py-1 text-xs font-medium text-neutral-600 hover:bg-neutral-300"
        >
          No
        </button>
      </div>
    ) : (
      <button
        type="button"
        onClick={() => setConfirm(true)}
        className="text-xs font-medium text-red-500 hover:text-red-700 transition-colors"
      >
        Remove
      </button>
    )
  ) : null

  if (card) {
    return (
      <div className="chigzo-card p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-cluvo-primary/10 text-xs font-bold text-cluvo-primary">
              {initial}
            </div>
            <span className="truncate font-medium text-neutral-700">{displayName}</span>
          </div>
          {rolePill}
        </div>
        <div className="mt-2 flex items-center justify-between gap-3 border-t border-neutral-100 pt-2 text-xs">
          <span className="text-neutral-500">Joined {joined}</span>
          {removeControl}
        </div>
        {error && (
          <p role="alert" className="mt-2 text-xs text-red-600">{error}</p>
        )}
      </div>
    )
  }

  return (
    <tr className="border-b border-neutral-100 transition-colors hover:bg-neutral-50">
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-cluvo-primary/10 text-xs font-bold text-cluvo-primary">
            {initial}
          </div>
          <span className="font-medium text-neutral-700">{displayName}</span>
        </div>
      </td>
      <td className="px-4 py-3">{rolePill}</td>
      <td className="px-4 py-3 text-neutral-500">{joined}</td>
      <td className="px-4 py-3 text-right">
        {removeControl}
        {error && <p role="alert" className="mt-1 text-xs text-red-600">{error}</p>}
      </td>
    </tr>
  )
}

import { useEffect, useState } from "react"
import { supabase } from "../../supabase"
import { fetchOrganizerContacts, type OrgContact } from "../../lib/organizer-contacts"
import { isCheckInEligible } from "../../lib/event-lifecycle"

interface Registration {
  id: string
  user_id: string
  status: string
  qr_code: string | null
  profiles: { email?: string; first_name?: string; last_name?: string; username?: string } | null
  events?: { community_id?: string; status?: string; start_date?: string; end_date?: string } | null
}

interface Props {
  eventId: string | null
  communityId: string | undefined
  onCheckIn: (qrCode: string) => void
}

export default function ManualLookup({ eventId, communityId, onCheckIn }: Props) {
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<Registration[]>([])
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [contacts, setContacts] = useState<Map<string, OrgContact>>(new Map())
  const [contactsError, setContactsError] = useState(false)
  const [contactsRefreshKey, setContactsRefreshKey] = useState(0)
  const [searchError, setSearchError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setContactsError(false)
    fetchOrganizerContacts().then((map) => {
      if (!active) return
      setContacts(map)
      setContactsError(map.size === 0)
    })
    return () => { active = false }
  }, [contactsRefreshKey])

  async function handleSearch() {
    if (!query.trim()) return
    setSearching(true)
    setSearched(true)
    setSearchError(null)

    let queryBuilder = supabase
      .from("registrations")
      .select("id, user_id, status, qr_code, profiles(first_name, last_name, username), events!inner(community_id, status, start_date, end_date)")
      .is("deleted_at", null)
      .in("status", ["confirmed", "attended"])

    if (eventId) {
      queryBuilder = queryBuilder.eq("event_id", eventId)
    } else if (communityId) {
      queryBuilder = queryBuilder.eq("events.community_id", communityId)
    }

    const { data: regs, error: queryError } = await queryBuilder

    if (queryError) {
      setResults([])
      setSearchError("Could not search registrations. Check your connection and try again.")
      setSearching(false)
      return
    }

    if (!regs) { setResults([]); setSearching(false); return }

    const eligibleRegs = (regs as any[]).filter((r) => {
      const event = Array.isArray(r.events) ? r.events[0] : r.events
      return !!event && isCheckInEligible(event)
    })

    const withEmail = eligibleRegs.map((r) => {
      // PostgREST returns one object for a single FK join, but some queries
      // expose it as an array — handle both so names are never dropped.
      const profile = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles
      return {
        ...r,
        profiles: profile
          ? { ...profile, email: profile.email || contacts.get(r.user_id)?.email || "" }
          : null,
      } as Registration
    })

    const filtered = withEmail.filter(r => {
      const profile = r.profiles
      const name = `${profile?.first_name || ""} ${profile?.last_name || ""}`.trim().toLowerCase()
      const username = profile?.username?.toLowerCase() || ""
      const email = profile?.email?.toLowerCase() || ""
      const q = query.toLowerCase()
      return name.includes(q) || username.includes(q) || email.includes(q) || r.id.toLowerCase().includes(q)
    })

    setResults(filtered.slice(0, 10))
    setSearching(false)
  }

  function handleCheckIn(reg: Registration) {
    if (reg.qr_code) {
      onCheckIn(reg.qr_code)
    }
  }

  return (
    <div className="chigzo-card p-4">
      <h3 className="text-sm font-semibold text-neutral-700 mb-3">Manual Lookup</h3>
      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && handleSearch()}
          placeholder="Search by name, email, or booking ID..."
          className="flex-1 chigzo-input"
        />
        <button
          onClick={handleSearch}
          disabled={searching || !query.trim()}
          className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm text-white font-medium hover:bg-blue-700 transition-colors disabled:opacity-50 sm:w-auto"
        >
          {searching ? "Searching..." : "Search"}
        </button>
      </div>

      {contactsError && (
        <div role="status" className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <span>Couldn't load attendee emails. Search by name or booking ID still works.</span>
          <button type="button" onClick={() => setContactsRefreshKey((k) => k + 1)} className="shrink-0 font-semibold underline">
            Retry
          </button>
        </div>
      )}

      {searchError && (
        <p role="alert" className="py-4 text-center text-sm text-red-600">{searchError}</p>
      )}

      {searched && !searchError && results.length === 0 && !searching && (
        <p className="text-sm text-neutral-500 text-center py-4">No registrations found</p>
      )}

      {results.length > 0 && (
        <div className="space-y-2 max-h-64 overflow-y-auto">
          {results.map(r => (
            <div key={r.id} className="flex items-center justify-between rounded-lg border border-neutral-100 bg-neutral-50 p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-neutral-800 truncate">
                  {[r.profiles?.first_name, r.profiles?.last_name].filter(Boolean).join(" ") || r.profiles?.username || "Unknown"}
                </p>
                <p className="text-xs text-neutral-500 truncate">{r.profiles?.email}</p>
                <p className="text-xs text-neutral-500">#{r.id.split("-")[0]}</p>
              </div>
              <button
                onClick={() => handleCheckIn(r)}
                disabled={!r.qr_code || r.status === "attended"}
                className="ml-3 rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {r.status === "attended" ? "Checked In" : "Check In"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

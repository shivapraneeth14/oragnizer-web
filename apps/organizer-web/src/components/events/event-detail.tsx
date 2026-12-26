import { useState, useEffect, useCallback, useRef, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { supabase } from "../../supabase"
import { copyText } from "../../lib/clipboard"
import { cloudinaryImageUrl } from "../../lib/cloudinary"
import { shareBase, isMobileDevice } from "../../lib/share"
import { fetchOrganizerContacts, type OrgContact } from "../../lib/organizer-contacts"
import {
  canEditEvent,
  canCancelEvent,
  isEventClosed,
  getEventDisplayStatus,
  getEventStatusLabel,
  eventStatusColors,
} from "../../lib/event-lifecycle"
import type { Event, Profile, Payment } from "shared"
import { useOptionalAccess } from "../../access-context"
import CancellationProgressModal from "./cancellation-progress-modal"
import RestrictUserDialog from "./restrict-user-dialog"
import { formatRupees } from "../../lib/format-money"

const PAGE = 100

type PaymentSummary = Pick<Payment, "amount" | "organizer_share" | "status">

interface RegistrationWithDetails {
  id: string
  user_id: string
  status: "pending" | "confirmed" | "cancelled" | "attended"
  registered_at: string
  profiles: Pick<Profile, "email" | "first_name" | "last_name">
  payments: PaymentSummary | null
}

// payments.registration_id is UNIQUE, so PostgREST embeds one payment as an
// object, not an array. Accept both shapes so older/mocked responses work too.
export function normalizePayment(
  payments: PaymentSummary | PaymentSummary[] | null | undefined,
): PaymentSummary | null {
  if (!payments) return null
  return Array.isArray(payments) ? payments[0] ?? null : payments
}

interface MessageWithProfile {
  id: string
  event_id: string
  user_id: string
  content: string
  created_at: string
  updated_at: string
  profiles: Pick<Profile, "first_name" | "last_name" | "avatar_url"> | null
}

interface RestrictedUserWithProfile {
  id: string
  user_id: string
  event_id: string | null
  expires_at: string | null
  placed_by_admin?: boolean
  profiles: Pick<Profile, "first_name" | "last_name" | "email"> | null
}

interface Props {
  event: Event
  onEdit: () => void
  onCancel: () => void
  onClose: () => void
  onCheckIn?: () => void
}

const statusColors: Record<string, string> = {
  draft: "bg-neutral-100 text-neutral-600",
  published: "bg-green-100 text-green-700",
  cancelling: "bg-amber-100 text-amber-800",
  cancelled: "bg-red-100 text-red-600",
  completed: "bg-blue-100 text-blue-600",
}

const regStatusColors: Record<string, string> = {
  pending: "bg-yellow-100 text-yellow-700",
  confirmed: "bg-green-100 text-green-700",
  cancelled: "bg-red-100 text-red-600",
  attended: "bg-blue-100 text-blue-600",
}

const payStatusColors: Record<string, string> = {
  pending: "bg-yellow-100 text-yellow-700",
  success: "bg-green-100 text-green-700",
  failed: "bg-red-100 text-red-600",
  refunded: "bg-neutral-100 text-neutral-600",
}

function formatDateTime(dateStr: string) {
  return new Date(dateStr).toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  })
}

function formatPrice(paise: number) {
  return paise === 0 ? "Free" : formatRupees(paise)
}

function formatTimeAgo(dateStr: string) {
  const now = Date.now()
  const diff = now - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return "Just now"
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return new Date(dateStr).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

export default function EventDetail({ event, onEdit, onCancel, onClose, onCheckIn }: Props) {
  const access = useOptionalAccess()
  const canEdit = access ? access.can("events.edit", event.id) : true
  const canCancel = access ? access.can("events.cancel", event.id) : true
  const canCheckIn = access ? access.can("check_in.scan", event.id) : true
  const canModerate = access ? access.can("discussions.moderate", event.id) : false
  // Attendee emails belong to the owner; staff work with names (RBAC-3).
  const isOwner = access ? access.activeRelation?.kind === "owner" : true
  const [activeTab, setActiveTab] = useState<"registrations" | "discussion">("registrations")
  const registrationsTabRef = useRef<HTMLButtonElement>(null)
  const discussionTabRef = useRef<HTMLButtonElement>(null)

  const handleTabKeyDown = (event: React.KeyboardEvent) => {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"]
    if (!keys.includes(event.key)) return
    event.preventDefault()

    let next: "registrations" | "discussion" = activeTab
    if (event.key === "Home") next = "registrations"
    else if (event.key === "End") next = "discussion"
    else next = activeTab === "registrations" ? "discussion" : "registrations"

    setActiveTab(next)
    ;(next === "registrations" ? registrationsTabRef : discussionTabRef).current?.focus()
  }
  const [registrations, setRegistrations] = useState<RegistrationWithDetails[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [messages, setMessages] = useState<MessageWithProfile[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState("")
  const [menuForId, setMenuForId] = useState<string | null>(null)
  const [menuPosition, setMenuPosition] = useState<{ top: number; right: number } | null>(null)
  const [restrictedUsers, setRestrictedUsers] = useState<RestrictedUserWithProfile[]>([])
  const [restrictTarget, setRestrictTarget] = useState<{ id: string; name: string } | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [regTotal, setRegTotal] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [progressJobId, setProgressJobId] = useState<string | null>(null)
  const [restrictSearch, setRestrictSearch] = useState("")
  const [contacts, setContacts] = useState<Map<string, OrgContact>>(new Map())
  const [contactsError, setContactsError] = useState(false)
  const [contactsRefreshKey, setContactsRefreshKey] = useState(0)
  const [searchResults, setSearchResults] = useState<Pick<Profile, "id" | "first_name" | "last_name" | "email">[]>([])
  const [searching, setSearching] = useState(false)
  const [newMessage, setNewMessage] = useState("")
  const [sending, setSending] = useState(false)
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [descTabIndex, setDescTabIndex] = useState(0)
  const [showShareOptions, setShowShareOptions] = useState(false)
  const [shareCopied, setShareCopied] = useState(false)
  const regIdsRef = useRef<Set<string>>(new Set())
  const contactsRef = useRef<Map<string, OrgContact>>(new Map())
  const profileCacheRef = useRef<Map<string, Pick<Profile, "first_name" | "last_name" | "avatar_url">>>(new Map())

  useEffect(() => { setDescTabIndex(0) }, [event.id])

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session) setCurrentUserId(session.user.id)
    })
  }, [])

  useEffect(() => {
    if (!showShareOptions && !menuForId) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setShowShareOptions(false)
      setMenuForId(null)
      setMenuPosition(null)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [showShareOptions, menuForId])

  // A fixed menu would drift if the page or list scrolls or the viewport resizes.
  useEffect(() => {
    if (!menuForId) return
    const closeMenu = () => {
      setMenuForId(null)
      setMenuPosition(null)
    }
    window.addEventListener("resize", closeMenu)
    window.addEventListener("scroll", closeMenu, true)
    return () => {
      window.removeEventListener("resize", closeMenu)
      window.removeEventListener("scroll", closeMenu, true)
    }
  }, [menuForId])

  const toggleMessageMenu = (event: React.MouseEvent<HTMLButtonElement>, msgId: string) => {
    if (menuForId === msgId) {
      setMenuForId(null)
      setMenuPosition(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const menuHeight = 120
    const openUpward = rect.bottom + 4 + menuHeight > window.innerHeight
    setMenuForId(msgId)
    setMenuPosition({
      top: openUpward ? Math.max(8, rect.top - menuHeight - 4) : rect.bottom + 4,
      right: Math.max(8, window.innerWidth - rect.right),
    })
  }

  // Contacts (email) are fetched through the authorized organizer endpoint and
  // used to decorate rows below. profiles.email is no longer readable directly
  // by clients (202610120005). An empty map means the call failed (the endpoint
  // always includes the caller), so expose a retry instead of blank emails.
  useEffect(() => {
    if (!isOwner) return
    let active = true
    setContactsError(false)
    fetchOrganizerContacts().then((map) => {
      if (!active) return
      setContacts(map)
      contactsRef.current = map
      setContactsError(map.size === 0)
    })
    return () => { active = false }
  }, [contactsRefreshKey, isOwner])

  useEffect(() => {
    if (contacts.size === 0) return
    setRegistrations((prev) =>
      prev.map((r) => ({
        ...r,
        profiles: { ...r.profiles, email: r.profiles?.email || contacts.get(r.user_id)?.email || "" },
      }))
    )
    setRestrictedUsers((prev) =>
      prev.map((ru) =>
        ru.profiles
          ? { ...ru, profiles: { ...ru.profiles, email: ru.profiles.email || contacts.get(ru.user_id)?.email || "" } }
          : ru
      )
    )
  }, [contacts])

  const loadRegistrations = useCallback(async (offset = 0) => {
    // A refresh keeps as many rows on screen as were already loaded.
    const size = offset === 0 ? Math.max(PAGE, regIdsRef.current.size) : PAGE
    const { data, error, count } = await supabase
      .from("event_attendees")
      .select("id, user_id, status, registered_at, profiles:user_id(first_name, last_name), payments(amount, organizer_share, status)", { count: "exact" })
      .eq("event_id", event.id)
      .is("deleted_at", null)
      .order("registered_at", { ascending: false })
      .order("id")
      .range(offset, offset + size - 1)
    if (error) {
      setError("Could not load registrations. Refresh to try again.")
    } else {
      setError(null)
      const rows = ((data || []) as unknown as Array<
        Omit<RegistrationWithDetails, "payments"> & { payments: PaymentSummary | PaymentSummary[] | null }
      >).map((r) => ({
        ...r,
        payments: normalizePayment(r.payments),
        profiles: { ...r.profiles, email: r.profiles?.email || contactsRef.current.get(r.user_id)?.email || "" },
      }))
      if (offset === 0) regIdsRef.current = new Set()
      const fresh = rows.filter((r) => !regIdsRef.current.has(r.id))
      for (const r of rows) regIdsRef.current.add(r.id)
      setRegistrations((prev) => (offset === 0 ? rows : [...prev, ...fresh]))
      setRegTotal(count ?? regIdsRef.current.size)
    }
    setLoading(false)
  }, [event.id])

  useEffect(() => {
    setLoading(true)
    regIdsRef.current = new Set()
    loadRegistrations()
  }, [loadRegistrations])

  useEffect(() => {
    const channel = supabase
      .channel(`event-registrations-live-${event.id}-${crypto.randomUUID().slice(0, 8)}`)
      .on(
        "postgres_changes",
        // Bookings themselves are private to the ticket holder; the event's
        // sold count changes with every booking and cancellation.
        { event: "UPDATE", schema: "public", table: "events", filter: `id=eq.${event.id}` },
        () => { loadRegistrations() }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "payments" },
        (payload: { new: { registration_id?: string } | null; old: { registration_id?: string } | null }) => {
          const row = payload.new ?? payload.old
          if (row?.registration_id && regIdsRef.current.has(row.registration_id)) {
            loadRegistrations()
          }
        }
      )
      .subscribe()
    // Check-ins do not change the sold count, so look again while visible.
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") loadRegistrations()
    }, 30_000)
    return () => { window.clearInterval(poll); supabase.removeChannel(channel) }
  }, [event.id, loadRegistrations])

  useEffect(() => {
    if (activeTab !== "discussion") return
    loadDiscussion()
    if (canModerate) loadRestrictedUsers()
  }, [activeTab, event.id, contacts, canModerate])

  useEffect(() => {
    if (activeTab !== "discussion") return
    const channel = supabase
      .channel(`event-messages-live-${event.id}-${crypto.randomUUID().slice(0, 8)}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "event_messages", filter: `event_id=eq.${event.id}` },
        (payload: { new: { id: string; event_id: string; user_id: string; content: string; created_at: string; updated_at: string } }) => {
          const newMsg = payload.new
          if (!newMsg?.id) return
          setMessages((prev) => {
            if (prev.some((m) => m.id === newMsg.id)) return prev
            const cached = profileCacheRef.current.get(newMsg.user_id) || null
            const fullMsg: MessageWithProfile = {
              ...newMsg,
              profiles: cached,
            }
            return [...prev, fullMsg]
          })
          if (!profileCacheRef.current.has(newMsg.user_id)) {
            supabase
              .from("profiles")
              .select("first_name, last_name, avatar_url")
              .eq("id", newMsg.user_id)
              .maybeSingle()
              .then(({ data: prof }) => {
                if (prof) {
                  profileCacheRef.current.set(newMsg.user_id, prof)
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.user_id === newMsg.user_id && !m.profiles
                        ? { ...m, profiles: prof }
                        : m
                    )
                  )
                }
              })
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "event_messages", filter: `event_id=eq.${event.id}` },
        (payload: { new: { id?: string; content?: string; updated_at?: string } | null }) => {
          const updated = payload.new
          if (updated?.id) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === updated.id
                  ? {
                      ...m,
                      content: updated.content ?? m.content,
                      updated_at: updated.updated_at ?? m.updated_at,
                    }
                  : m
              )
            )
          }
        }
      )
      .on(
        "postgres_changes",
        // A delete carries only the id, so an event filter would never match.
        { event: "DELETE", schema: "public", table: "event_messages" },
        (payload: { old: { id?: string } | null }) => {
          const deletedId = payload.old?.id
          if (deletedId) {
            setMessages((prev) => prev.filter((m) => m.id !== deletedId))
          }
        }
      )
      .subscribe()
    return () => {
      supabase.removeChannel(channel)
    }
  }, [activeTab, event.id])

  async function loadDiscussion() {
    setMessagesLoading(true)
    setMessagesError(null)
    try {
      const { data, error } = await supabase
        .from("event_messages")
        .select("id, event_id, user_id, content, created_at, updated_at, profiles:user_id(first_name, last_name, avatar_url)")
        .eq("event_id", event.id)
        .order("created_at", { ascending: true })
      if (error) {
        setMessagesError(error.message)
      } else {
        const list = data as unknown as MessageWithProfile[]
        for (const m of list) {
          if (m.profiles) {
            profileCacheRef.current.set(m.user_id, m.profiles)
          }
        }
        setMessages(list)
      }
    } catch (err) {
      setMessagesError((err as Error).message)
    }
    setMessagesLoading(false)
  }

  async function loadRestrictedUsers() {
    const { data, error } = await supabase
      .from("discussion_bans")
      .select("id, user_id, event_id, expires_at, placed_by_admin, profiles:user_id(first_name, last_name)")
      .eq("community_id", event.community_id)
      .is("lifted_at", null)
      .or(`event_id.is.null,event_id.eq.${event.id}`)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .order("created_at", { ascending: false })
    if (error) {
      setActionError("Could not load restricted people. Refresh to try again.")
      return
    }
    setRestrictedUsers(
      ((data || []) as unknown as RestrictedUserWithProfile[]).map((ru) =>
        ru.profiles
          ? { ...ru, profiles: { ...ru.profiles, email: contacts.get(ru.user_id)?.email || "" } }
          : ru
      )
    )
  }

  async function deleteMessage(id: string) {
    setActionError(null)
    const { data, error } = await supabase.from("event_messages").delete().eq("id", id).select("id")
    if (error || !data?.length) {
      setActionError("This message could not be deleted. It may be from the community owner, or already gone.")
      return
    }
    setMessages((prev) => prev.filter((m) => m.id !== id))
  }

  async function saveEdit(id: string) {
    const content = editText.trim()
    if (!content) return
    setActionError(null)
    const { data, error } = await supabase.from("event_messages").update({ content }).eq("id", id).select("id")
    if (error || !data?.length) {
      setActionError("Your change could not be saved. You may no longer be able to post here.")
      return
    }
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, content, updated_at: new Date().toISOString() } : m)))
    setEditingId(null)
    setEditText("")
  }

  async function liftRestriction(userId: string) {
    setActionError(null)
    for (const ban of restrictedUsers.filter((r) => r.user_id === userId)) {
      const { error } = await supabase.rpc("lift_discussion_ban", { p_ban_id: ban.id })
      if (error) { setActionError(error.message); break }
    }
    void loadRestrictedUsers()
  }

  async function sendMessage() {
    const text = newMessage.trim()
    if (!text || !currentUserId) return
    setSending(true)
    setActionError(null)
    const { error } = await supabase.from("event_messages").insert({ event_id: event.id, user_id: currentUserId, content: text })
    if (error) {
      setActionError(error.code === "42501" ? "You cannot post in this discussion." : "Your message was not sent. Please try again.")
    } else {
      setNewMessage("")
      void loadDiscussion()
    }
    setSending(false)
  }

  async function searchUsers(query: string) {
    setRestrictSearch(query)
    const q = query.replace(/[%,()*\\"]/g, " ").trim()
    if (q.length < 2) {
      setSearchResults([])
      return
    }
    setSearching(true)
    // Filtered by the database, so large communities are searched completely.
    const { data, error } = await supabase
      .from("community_members")
      .select("profiles:user_id!inner(id, first_name, last_name, username)")
      .eq("community_id", event.community_id)
      .neq("role", "OWNER")
      .or(`first_name.ilike.%${q}%,last_name.ilike.%${q}%,username.ilike.%${q}%`, { referencedTable: "profiles" })
      .limit(10)
    if (error) setActionError("Could not search members. Please try again.")
    const rows = (data || []) as unknown as { profiles: Pick<Profile, "id" | "first_name" | "last_name"> | null }[]
    setSearchResults(
      rows
        .map((m) => m.profiles)
        .filter((p): p is NonNullable<typeof p> => !!p && !restrictedUserIds.has(p.id))
        .map((p) => ({ id: p.id, first_name: p.first_name, last_name: p.last_name, email: contacts.get(p.id)?.email || "" })),
    )
    setSearching(false)
  }

  async function showProgress() {
    const { data, error } = await supabase.from("event_cancellation_jobs").select("id").eq("event_id", event.id).maybeSingle()
    if (error || !data) setActionError("Refund progress is not available right now.")
    else setProgressJobId(data.id)
  }

  const restrictedUserIds = new Set(restrictedUsers.map((r) => r.user_id))

  return (
    <div>
      <button
        onClick={onClose}
        className="mb-4 flex items-center gap-1.5 text-sm font-medium text-cluvo-primary hover:text-cluvo-primary-dark"
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 12H5m7-7l-7 7 7 7" />
        </svg>
        Back to Events
      </button>

      <div>
        {event.image_url && (
          <img
            src={cloudinaryImageUrl(event.image_url, { width: 1400 })}
            alt=""
            loading="eager"
            fetchPriority="high"
            decoding="async"
            className="h-[220px] w-full rounded-[13px] object-cover object-[center_48%] sm:h-[258px]"
          />
        )}

        <div className="mt-7 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <h1 className="min-w-0 font-display text-[26px] font-extrabold leading-tight tracking-[-0.045em] text-cluvo-primary sm:text-[30px]">
            {event.title}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && canEditEvent(event) && (
              <button
                onClick={onEdit}
                className="chigzo-btn chigzo-btn-outline chigzo-btn-sm"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
                Edit
              </button>
            )}
            {canCancel && canCancelEvent(event) && (
              <button
                onClick={onCancel}
                className="chigzo-btn chigzo-btn-outline chigzo-btn-sm"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <circle cx="12" cy="12" r="10" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="m15 9-6 6m0-6 6 6" />
                </svg>
                {event.status === "draft" ? "Delete draft" : "Request cancellation"}
              </button>
            )}
            {event.status === "cancelling" && canCancel && (
              <button onClick={showProgress} className="chigzo-btn chigzo-btn-outline chigzo-btn-sm">Refund progress</button>
            )}
            {canCheckIn && !isEventClosed(event) && event.status !== "cancelled" && event.status !== "cancelling" && onCheckIn && (
              <button
                onClick={onCheckIn}
                className="chigzo-btn chigzo-btn-primary chigzo-btn-sm"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 12h10" />
                </svg>
                Check In
              </button>
            )}
            <div className="relative">
              <button
                aria-haspopup="menu"
                aria-expanded={showShareOptions}
                onClick={async () => {
                  const url = `${shareBase()}events/${event.id}`;
                  if (navigator.share && isMobileDevice()) {
                    try {
                      await navigator.share({ title: `Check out ${event.title} on chigzo`, url });
                    } catch {
                      // user cancelled — do nothing
                    }
                  } else {
                    setShowShareOptions(!showShareOptions);
                  }
                }}
                className={`chigzo-btn chigzo-btn-sm ${shareCopied ? "chigzo-btn-primary" : "chigzo-btn-outline"}`}
              >
                {shareCopied ? (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                ) : (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <circle cx="18" cy="5" r="3" />
                    <circle cx="6" cy="12" r="3" />
                    <circle cx="18" cy="19" r="3" />
                    <line x1="8.59" x2="15.42" y1="13.51" y2="17.49" />
                    <line x1="15.41" x2="8.59" y1="6.51" y2="10.49" />
                  </svg>
                )}
                {shareCopied ? 'Copied!' : 'Share'}
              </button>

              {showShareOptions && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowShareOptions(false)} />
                  <div className="absolute right-0 top-full z-50 mt-2 w-48 chigzo-card shadow-lg" role="menu" aria-label="Share event">
                    <div className="p-1.5" role="none">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const text = encodeURIComponent(`Check out ${event.title} on chigzo!\n${shareBase()}events/${event.id}`);
                          window.open(`https://wa.me/?text=${text}`, '_blank');
                          setShowShareOptions(false);
                        }}
                        className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-neutral-700 hover:bg-neutral-100"
                      >
                        <svg className="h-5 w-5 text-green-500" fill="currentColor" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
                        WhatsApp
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          window.location.href = `mailto:?subject=${encodeURIComponent(`Check out ${event.title} on chigzo`)}&body=${encodeURIComponent(`${shareBase()}events/${event.id}`)}`;
                          setShowShareOptions(false);
                        }}
                        className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-neutral-700 hover:bg-neutral-100"
                      >
                        <svg className="h-5 w-5 text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                        </svg>
                        Email
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={async () => {
                          const ok = await copyText(`${shareBase()}events/${event.id}`);
                          if (!ok) return;
                          setShareCopied(true);
                          setShowShareOptions(false);
                          setTimeout(() => setShareCopied(false), 2000);
                        }}
                        className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-neutral-700 hover:bg-neutral-100"
                      >
                        <svg className="h-5 w-5 text-neutral-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                        Copy Link
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {event.cancellation_requested_at && !isEventClosed(event) && (
          <p role="status" className="mt-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            Cancellation requested on {formatDateTime(event.cancellation_requested_at)}. Ticket sales are paused while Chigzo reviews it. Existing tickets stay valid.
          </p>
        )}

        {actionError && <p role="alert" className="mt-4 text-sm text-red-600">{actionError}</p>}

        {isEventClosed(event) && (
          <div className="mt-6 flex items-center gap-2.5 rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3 text-xs text-neutral-600">
            <svg className="h-4 w-4 shrink-0 text-neutral-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
            <span>This event has concluded and is closed. It is in read-only mode — attendees, registrations, and ticket revenues remain viewable.</span>
          </div>
        )}

        <div className="mt-6 grid items-start gap-[22px] lg:grid-cols-[1.65fr_0.85fr]">
          <section className="chigzo-card min-h-[318px] overflow-hidden" aria-label="Event information">
            <div className="px-6 pb-4 pt-6 sm:px-7">
              {(() => {
                const displayStatus = getEventDisplayStatus(event)
                return (
                  <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-bold ${eventStatusColors[displayStatus]}`}>
                    <span className="h-1.5 w-1.5 rounded-full bg-current" />
                    {getEventStatusLabel(displayStatus)}
                  </span>
                )
              })()}
            </div>

            {event.description ? (() => {
              const sections = event.description!.split(/\n(?=## )/)
              const parsed = sections.map(s => {
                const match = s.match(/^## (.+?)\n([\s\S]*)$/)
                return match ? { title: match[1], content: match[2] } : null
              }).filter(Boolean) as { title: string; content: string }[]

              if (parsed.length === 0) {
                return (
                  <div className="px-6 pb-7 sm:px-7">
                    <h2 className="font-display text-base font-extrabold tracking-[-0.025em] text-cluvo-primary">About</h2>
                    <p className="mt-3 text-sm leading-relaxed text-neutral-600 whitespace-pre-line">{event.description}</p>
                  </div>
                )
              }

              const section = parsed[descTabIndex] ?? parsed[0]
              return (
                <div>
                  {parsed.length > 1 && (
                    <div className="flex flex-wrap gap-7 border-b border-neutral-200 px-6 sm:px-7">
                      {parsed.map((s, i) => (
                        <button
                          key={s.title}
                          onClick={() => setDescTabIndex(i)}
                          className={`relative pb-3 text-[13px] transition-colors ${
                            descTabIndex === i
                              ? "font-bold text-cluvo-primary"
                              : "font-semibold text-neutral-500 hover:text-neutral-700"
                          }`}
                        >
                          {s.title}
                          {descTabIndex === i && (
                            <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-cluvo-primary" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="px-6 py-7 sm:px-7">
                    <h2 className="font-display text-base font-extrabold tracking-[-0.025em] text-cluvo-primary">{section.title}</h2>
                    <p className="mt-3 text-sm leading-relaxed text-neutral-600 whitespace-pre-line">{section.content}</p>
                  </div>
                </div>
              )
            })() : (
              <div className="px-6 py-7 sm:px-7">
                <h2 className="font-display text-base font-extrabold tracking-[-0.025em] text-cluvo-primary">About</h2>
                <p className="mt-3 text-sm text-neutral-500">No description added yet.</p>
              </div>
            )}
          </section>

          <aside className="chigzo-card px-6 py-6 sm:px-[25px]" aria-label="Event details">
            <DetailRow icon={<CalendarIcon />} label="Start" value={formatDateTime(event.start_date)} />
            {event.end_date ? <DetailRow icon={<CalendarIcon />} label="End" value={formatDateTime(event.end_date)} /> : null}
            {event.location ? <DetailRow icon={<PinIcon />} label="Location" value={event.location} /> : null}
            {event.capacity ? (
              <DetailRow icon={<UsersIcon />} label="Capacity" value={`${event.booked_count || 0} / ${event.capacity}`} />
            ) : null}
            <DetailRow icon={<TicketIcon />} label="Price" value={formatPrice(event.price)} />
          </aside>
        </div>

          <div className="chigzo-card mt-6 overflow-hidden">
            {/* Tabs */}
            <div role="tablist" aria-label="Event sections" className="flex gap-7 border-b border-neutral-200 px-6 pt-5 sm:px-7">
              <button
                ref={registrationsTabRef}
                id="event-tab-registrations"
                role="tab"
                aria-selected={activeTab === "registrations"}
                aria-controls="event-tabpanel-registrations"
                tabIndex={activeTab === "registrations" ? 0 : -1}
                onKeyDown={handleTabKeyDown}
                onClick={() => setActiveTab("registrations")}
                className={`relative pb-4 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary focus-visible:ring-offset-2 ${
                  activeTab === "registrations"
                    ? "font-bold text-cluvo-primary"
                    : "font-semibold text-neutral-500 hover:text-neutral-700"
                }`}
              >
                Registrations {!loading && `(${regTotal})`}
                {activeTab === "registrations" && (
                  <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-cluvo-primary" />
                )}
              </button>
              <button
                ref={discussionTabRef}
                id="event-tab-discussion"
                role="tab"
                aria-selected={activeTab === "discussion"}
                aria-controls="event-tabpanel-discussion"
                tabIndex={activeTab === "discussion" ? 0 : -1}
                onKeyDown={handleTabKeyDown}
                onClick={() => setActiveTab("discussion")}
                className={`relative pb-4 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary focus-visible:ring-offset-2 ${
                  activeTab === "discussion"
                    ? "font-bold text-cluvo-primary"
                    : "font-semibold text-neutral-500 hover:text-neutral-700"
                }`}
              >
                Discussion {activeTab === "discussion" && !messagesLoading && `(${messages.length})`}
                {activeTab === "discussion" && (
                  <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-cluvo-primary" />
                )}
              </button>
            </div>

          {/* Registrations tab */}
          {activeTab === "registrations" && (
            <div
              role="tabpanel"
              id="event-tabpanel-registrations"
              aria-labelledby="event-tab-registrations"
              tabIndex={0}
            >
              {error && <p className="px-6 pt-4 text-sm text-red-500 sm:px-7">{error}</p>}
              {contactsError && (
                <div className="mx-6 mt-4 flex items-center justify-between gap-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-800 sm:mx-7">
                  <span className="flex items-center gap-2.5">
                    <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01" />
                    </svg>
                    Couldn't load attendee emails. Other details are still available.
                  </span>
                  <button
                    onClick={() => setContactsRefreshKey((k) => k + 1)}
                    className="shrink-0 text-xs font-extrabold text-amber-900 underline hover:no-underline"
                  >
                    Retry
                  </button>
                </div>
              )}
              {loading ? (
                <div className="flex justify-center py-14">
                  <svg className="h-5 w-5 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                </div>
              ) : registrations.length === 0 ? (
                <div className="mx-6 my-5 rounded-xl border border-neutral-200 py-10 text-center sm:mx-7">
                  <svg className="mx-auto h-8 w-8 text-neutral-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  <p className="mt-2 text-sm text-neutral-500">No registrations yet.</p>
                </div>
              ) : (
                <>
                  {/* Mobile: stacked cards */}
                  <div className="space-y-2 px-5 pb-5 pt-4 md:hidden">
                    {registrations.map((reg) => {
                      const isFree = event.price === 0
                      const payment = reg.payments
                      return (
                        <div key={reg.id} className="chigzo-card p-3 text-sm">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-medium text-neutral-900 truncate">
                                {[reg.profiles?.first_name, reg.profiles?.last_name].filter(Boolean).join(" ") || "—"}
                              </p>
                              {isOwner && <p className="mt-0.5 text-xs text-neutral-500 truncate">{reg.profiles?.email || "—"}</p>}
                            </div>
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${regStatusColors[reg.status]}`}>
                              {reg.status.charAt(0).toUpperCase() + reg.status.slice(1)}
                            </span>
                          </div>
                          <div className="mt-2 flex items-center justify-between border-t border-neutral-100 pt-2 text-xs">
                            <div className="flex items-center gap-2">
                              {isFree ? (
                                <span className="rounded-full bg-neutral-100 px-2 py-0.5 font-medium text-neutral-600">Free</span>
                              ) : payment ? (
                                <>
                                  <span className={`inline-block rounded-full px-2 py-0.5 font-medium ${payStatusColors[payment.status]}`}>
                                    {payment.status.charAt(0).toUpperCase() + payment.status.slice(1)}
                                  </span>
                                  {payment.amount > 0 && (
                                    <span className="font-medium text-neutral-600" title="Amount paid">
                                      {formatRupees(payment.amount)}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="text-neutral-400">—</span>
                              )}
                            </div>
                            <span className="text-neutral-500">
                              {new Date(reg.registered_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>

                  {/* Desktop: table */}
                  <div className="hidden overflow-x-auto px-6 pb-6 pt-4 md:block sm:px-7">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-neutral-100 text-left text-[11px] font-bold text-neutral-500">
                          <th className="rounded-l-lg px-4 py-3">Name</th>
                          {isOwner && <th className="px-4 py-3">Email</th>}
                          <th className="px-4 py-3">Status</th>
                          <th className="px-4 py-3">Payment</th>
                          <th className="rounded-r-lg px-4 py-3">Date</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-neutral-100">
                        {registrations.map((reg) => {
                          const isFree = event.price === 0
                          const payment = reg.payments
                          return (
                            <tr key={reg.id} className="hover:bg-neutral-50">
                              <td className="px-4 py-4 font-semibold text-neutral-900">
                                {[reg.profiles?.first_name, reg.profiles?.last_name].filter(Boolean).join(" ") || "—"}
                              </td>
                              {isOwner && <td className="px-4 py-4 text-neutral-500">{reg.profiles?.email || "—"}</td>}
                              <td className="px-4 py-4">
                                <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${regStatusColors[reg.status]}`}>
                                  {reg.status.charAt(0).toUpperCase() + reg.status.slice(1)}
                                </span>
                              </td>
                              <td className="px-4 py-4">
                                {isFree ? (
                                  <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-semibold text-neutral-600">Free</span>
                                ) : payment ? (
                                  <>
                                    <span className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${payStatusColors[payment.status]}`}>
                                      {payment.status.charAt(0).toUpperCase() + payment.status.slice(1)}
                                    </span>
                                    {payment.amount > 0 && (
                                      <span className="ml-2 text-xs font-semibold text-neutral-600">
                                        {formatRupees(payment.amount)}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <span className="text-xs text-neutral-500">—</span>
                                )}
                              </td>
                              <td className="px-4 py-4 text-xs text-neutral-500">
                                {new Date(reg.registered_at).toLocaleDateString("en-US", {
                                  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
                                })}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  {regTotal > registrations.length && (
                    <div className="pb-5 text-center">
                      <button
                        type="button"
                        disabled={loadingMore}
                        onClick={async () => { setLoadingMore(true); await loadRegistrations(registrations.length); setLoadingMore(false) }}
                        className="text-xs font-semibold text-cluvo-primary hover:underline disabled:opacity-50"
                      >
                        {loadingMore ? "Loading…" : `Load more (${registrations.length} of ${regTotal})`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Discussion tab */}
          {activeTab === "discussion" && (
            <div
              role="tabpanel"
              id="event-tabpanel-discussion"
              aria-labelledby="event-tab-discussion"
              tabIndex={0}
              className="space-y-4 p-5 sm:p-6"
            >
              {/* Messages */}
              {event.discussion_enabled && (
                <div className="chigzo-card">
                  <div className="px-4 py-3 border-b border-neutral-100">
                    <h4 className="text-sm font-semibold text-neutral-700">Messages</h4>
                  </div>

                  {messagesError && (
                    <p className="p-4 text-sm text-red-500">{messagesError}</p>
                  )}

                  {messagesLoading ? (
                    <div className="flex justify-center py-10">
                      <svg className="h-5 w-5 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                    </div>
                  ) : messages.length === 0 ? (
                    <div className="py-10 text-center">
                      <svg className="mx-auto h-8 w-8 text-neutral-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                      </svg>
                      <p className="mt-2 text-sm text-neutral-500">No messages yet.</p>
                    </div>
                  ) : (
                    <div className="divide-y divide-neutral-100 max-h-96 overflow-y-auto">
                      {messages.map((msg) => (
                        <div key={msg.id} className="px-4 py-3 hover:bg-neutral-50 group">
                          {editingId === msg.id ? (
                            <div className="flex flex-wrap gap-2">
                              <input
                                type="text"
                                value={editText}
                                onChange={(e) => setEditText(e.target.value)}
                                className="flex-1 chigzo-input"
                                autoFocus
                              />
                              <button
                                onClick={() => saveEdit(msg.id)}
                                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
                              >
                                Save
                              </button>
                              <button
                                onClick={() => { setEditingId(null); setEditText("") }}
                                className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-50"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-start gap-3">
                              <div className="h-8 w-8 shrink-0 rounded-full bg-cluvo-primary/10 flex items-center justify-center text-xs font-bold text-cluvo-primary">
                                {(msg.profiles?.first_name?.[0] || msg.profiles?.last_name?.[0] || "U").toUpperCase()}
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="text-sm font-medium text-neutral-900">
                                    {[msg.profiles?.first_name, msg.profiles?.last_name].filter(Boolean).join(" ") || "Unknown"}
                                  </span>
                                  <span className="text-xs text-neutral-500">{formatTimeAgo(msg.created_at)}</span>
                                  {msg.created_at !== msg.updated_at && (
                                    <span className="text-xs text-neutral-500 italic">(edited)</span>
                                  )}
                                </div>
                                <p className="mt-0.5 text-sm text-neutral-700">{msg.content}</p>
                              </div>
                              {msg.user_id === currentUserId && (
                                <div className="flex shrink-0 gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                                  <button
                                    onClick={() => { setEditingId(msg.id); setEditText(msg.content) }}
                                    className="rounded p-1 text-neutral-400 hover:text-neutral-600 hover:bg-neutral-100"
                                    title="Edit"
                                    aria-label="Edit message"
                                  >
                                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                  </button>
                                  <button
                                    onClick={() => deleteMessage(msg.id)}
                                    className="rounded p-1 text-neutral-400 hover:text-red-600 hover:bg-red-50"
                                    title="Delete"
                                    aria-label="Delete message"
                                  >
                                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  </button>
                                </div>
                              )}
                              {msg.user_id !== currentUserId && canModerate && (
                                <div className="relative shrink-0">
                                  <button
                                    onClick={(event) => toggleMessageMenu(event, msg.id)}
                                    className="rounded p-1 text-neutral-400 opacity-0 transition-opacity group-hover:opacity-100 hover:text-neutral-600 hover:bg-neutral-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                                    title="More"
                                    aria-label="Message actions"
                                    aria-haspopup="menu"
                                    aria-expanded={menuForId === msg.id}
                                  >
                                    <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
                                      <path d="M6 10a2 2 0 100 4 2 2 0 000-4zm6 0a2 2 0 100 4 2 2 0 000-4zm6 0a2 2 0 100 4 2 2 0 000-4z" />
                                    </svg>
                                  </button>
                                  {menuForId === msg.id && menuPosition && createPortal(
                                    <>
                                      <div
                                        className="fixed inset-0 z-40"
                                        onClick={() => { setMenuForId(null); setMenuPosition(null) }}
                                      />
                                      <div
                                        style={{ top: menuPosition.top, right: menuPosition.right }}
                                        className="fixed z-50 w-44 rounded-lg border border-neutral-200 bg-white py-1 shadow-medium"
                                        role="menu"
                                        aria-label="Message actions"
                                      >
                                        {restrictedUserIds.has(msg.user_id) ? (
                                          <button
                                            type="button"
                                            role="menuitem"
                                            onClick={() => { setMenuForId(null); setMenuPosition(null); void liftRestriction(msg.user_id) }}
                                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-neutral-700 hover:bg-neutral-50"
                                          >
                                            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                              <path strokeLinecap="round" strokeLinejoin="round" d="M8 11V7a4 4 0 118 0m-4 8v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2z" />
                                            </svg>
                                            Unrestrict
                                          </button>
                                        ) : (
                                          <button
                                            type="button"
                                            role="menuitem"
                                            onClick={() => { setMenuForId(null); setMenuPosition(null); setRestrictTarget({ id: msg.user_id, name: [msg.profiles?.first_name, msg.profiles?.last_name].filter(Boolean).join(" ") || "this person" }) }}
                                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                                          >
                                            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                              <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
                                            </svg>
                                            Restrict user
                                          </button>
                                        )}
                                          <button
                                            type="button"
                                            role="menuitem"
                                            onClick={() => { setMenuForId(null); setMenuPosition(null); deleteMessage(msg.id) }}
                                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                                          >
                                            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                              <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                            </svg>
                                            Delete message
                                          </button>
                                      </div>
                                    </>,
                                    document.body,
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Send message */}
              {event.discussion_enabled && (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={newMessage}
                    onChange={(e) => setNewMessage(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage() } }}
                    placeholder="Type a message..."
                    className="flex-1 chigzo-input"
                  />
                  <button
                    onClick={sendMessage}
                    disabled={sending || !newMessage.trim()}
                    className="w-full chigzo-btn chigzo-btn-primary disabled:opacity-50 disabled:cursor-not-allowed sm:w-auto"
                  >
                    {sending ? "Sending..." : "Send"}
                  </button>
                </div>
              )}

              {/* Restricted users */}
              {event.discussion_enabled && canModerate && (
                <div className="chigzo-card p-4 space-y-3">
                  <h4 className="text-sm font-semibold text-neutral-700">Restricted Users</h4>

                  {restrictedUsers.length > 0 && (
                    <div className="space-y-2 mb-3">
                      {restrictedUsers.map((ru) => (
                        <div key={ru.id} className="flex items-center justify-between gap-2 py-1.5 px-3 bg-neutral-50 rounded-lg">
                          <span className="min-w-0 truncate text-sm text-neutral-700">
                            {[ru.profiles?.first_name, ru.profiles?.last_name].filter(Boolean).join(" ") || ru.profiles?.email || "Member"}
                            <span className="ml-2 text-xs text-neutral-500">
                              {ru.event_id ? "This event" : "Whole community"} · {ru.expires_at ? `until ${formatDateTime(ru.expires_at)}` : "until lifted"}
                            </span>
                          </span>
                          {ru.placed_by_admin ? (
                            <span className="shrink-0 text-xs text-neutral-500">Placed by Chigzo</span>
                          ) : (
                            <button
                              onClick={() => void liftRestriction(ru.user_id)}
                              className="shrink-0 text-xs font-medium text-blue-600 hover:text-blue-800"
                            >
                              Unrestrict
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="relative">
                    <input
                      type="text"
                      placeholder="Search members by name or username..."
                      value={restrictSearch}
                      onChange={(e) => searchUsers(e.target.value)}
                      className="w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    />
                    {searching && (
                      <div className="absolute right-3 top-2.5">
                        <svg className="h-4 w-4 animate-spin text-neutral-400" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                      </div>
                    )}
                    {searchResults.length > 0 && (
                      <div className="absolute z-10 mt-1 w-full rounded-lg border border-neutral-200 bg-white shadow-lg">
                        {searchResults.map((u) => (
                          <button
                            key={u.id}
                            onClick={() => {
                              setRestrictTarget({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(" ") || "this person" })
                            }}
                            className="flex w-full items-center gap-2 px-3 py-2 text-sm text-neutral-700 hover:bg-neutral-50"
                          >
                            <span>{[u.first_name, u.last_name].filter(Boolean).join(" ") || u.email}</span>
                            <span className="text-xs text-neutral-500">{u.email}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {!event.discussion_enabled && (
                <div className="rounded-xl border border-neutral-200 bg-neutral-50 py-10 text-center">
                  <svg className="mx-auto h-8 w-8 text-neutral-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                  </svg>
                  <p className="mt-2 text-sm text-neutral-500">Discussion is disabled. Enable it in event settings.</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {restrictTarget && (
        <RestrictUserDialog
          eventId={event.id}
          person={restrictTarget}
          onClose={() => setRestrictTarget(null)}
          onDone={() => { setRestrictTarget(null); setRestrictSearch(""); setSearchResults([]); void loadRestrictedUsers() }}
        />
      )}
      {progressJobId && (
        <CancellationProgressModal
          event={event} jobId={progressJobId} initialEligible={0}
          onClose={() => setProgressJobId(null)} onCompleted={() => setProgressJobId(null)}
        />
      )}
    </div>
  )
}

function DetailRow({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="mb-4 flex gap-3.5 border-b border-neutral-200/70 pb-4 last:mb-0 last:border-0 last:pb-0">
      {icon}
      <div className="min-w-0">
        <p className="text-xs font-semibold text-neutral-500">{label}</p>
        <p className="mt-1 text-[13px] font-bold leading-snug text-neutral-800">{value}</p>
      </div>
    </div>
  )
}

function DetailIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="mt-0.5 h-[17px] w-[17px] shrink-0 text-neutral-400"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

function CalendarIcon() {
  return (
    <DetailIcon>
      <path d="M8 2v4" />
      <path d="M16 2v4" />
      <rect width="18" height="18" x="3" y="4" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 14h.01" />
      <path d="M12 14h.01" />
      <path d="M16 14h.01" />
      <path d="M8 18h.01" />
      <path d="M12 18h.01" />
      <path d="M16 18h.01" />
    </DetailIcon>
  )
}

function PinIcon() {
  return (
    <DetailIcon>
      <path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" />
      <circle cx="12" cy="10" r="3" />
    </DetailIcon>
  )
}

function UsersIcon() {
  return (
    <DetailIcon>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <path d="M16 3.128a4 4 0 0 1 0 7.744" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <circle cx="9" cy="7" r="4" />
    </DetailIcon>
  )
}

function TicketIcon() {
  return (
    <DetailIcon>
      <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
      <path d="M13 5v2" />
      <path d="M13 11v2" />
      <path d="M13 17v2" />
    </DetailIcon>
  )
}

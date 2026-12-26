import { lazy, Suspense, useCallback, useMemo, useRef, useState, useEffect } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { BrandLogo } from "ui"
import { useAuth } from "../auth-context"
import { useAccess } from "../access-context"
import { firstAllowedSection, relationCanSeeSection, relationDisplayName } from "../lib/access"
import CommunitySwitcher from "../components/access/community-switcher"
import AccessPage from "../components/access/access-page"
import { supabase } from "../supabase"
import { copyText } from "../lib/clipboard"
import { shareBase, isMobileDevice } from "../lib/share"
import { fetchOrganizerContacts } from "../lib/organizer-contacts"
import ProfileSection from "../components/profile/profile-section"
import EventList from "../components/events/event-list"
import EventDetail from "../components/events/event-detail"
import CancelEventConfirmDialog from "../components/events/cancel-event-confirm-dialog"
import MediaSection from "../components/media/media-section"
import PayoutSection from "../components/payout/payout-section"
import CouponsPage from "./coupons-page"
import SettingsPage from "../components/settings/settings-page"
import MemberRow from "../components/members/member-row"
import { useEvents, eventToForm } from "../hooks/use-events"
import { useDashboardOverview } from "../hooks/use-dashboard-overview"
import { useDebouncedValue } from "../hooks/use-debounced-value"
import { DEFAULT_EVENT_FILTERS, type EventFilters } from "../lib/event-filters"
import CommunityDetailsForm, { initialCommunityData, missingCommunityFields, type CommunityData } from "../components/community-details-form"
import TermsCheckbox from "../components/terms-checkbox"
import WaitingForApproval, { type CommunityApplicationData } from "../components/waiting-for-approval"
import { useIsDesktop } from "../hooks/use-is-desktop"
import { canEditEvent, canCancelEvent } from "../lib/event-lifecycle"
import { SectionLoader, ModalLoader } from "../components/loaders"
import type { Event } from "shared"
import type { EventFormData } from "../hooks/use-events"

const EventForm = lazy(() => import("../components/events/event-form"))
const CheckInPage = lazy(() => import("../pages/check-in-page"))

interface Member {
  user_id: string
  role: string
  joined_at: string
  email: string | null
  username: string | null
  first_name: string | null
  last_name: string | null
}

const MEMBERS_PAGE_SIZE = 50

const navItems = [
  { id: "dashboard", label: "Dashboard", icon: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" },
  { id: "events", label: "Events", icon: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" },
  { id: "coupons", label: "Coupons", icon: "M7 7h10M7 12h10M7 17h6M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" },
  { id: "members", label: "Members", icon: "M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" },
  { id: "access", label: "Team & Access", icon: "M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" },
  { id: "media", label: "Media", icon: "M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" },
  { id: "payout", label: "Payout", icon: "M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" },
  { id: "check-in", label: "Check-In", icon: "M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z" },
  { id: "settings", label: "Settings", icon: "M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" },
  { id: "profile", label: "Profile", icon: "M5.121 17.804A13.937 13.937 0 0112 16c2.5 0 4.847.655 6.879 1.804M15 10a3 3 0 11-6 0 3 3 0 016 0zm6 2a9 9 0 11-18 0 9 9 0 0118 0z" },
]

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ""
  const diff = Date.now() - then
  if (diff < 0) {
    return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" })
  }
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

function upcomingStatus(status: string): { label: string; className: string } {
  if (status === "draft") return { label: "Draft", className: "bg-neutral-100 text-neutral-600" }
  if (status === "cancelling") return { label: "Cancelling", className: "bg-amber-100 text-amber-800" }
  return { label: "Published", className: "bg-green-100 text-green-700" }
}

const sectionSubtitles: Record<string, string> = {
  events: "A place for gatherings.",
  coupons: "Create offers for your community.",
  members: "Keep your people close.",
  access: "Give the right people the right access.",
  media: "Tell your community story.",
  payout: "Keep the details together.",
  "check-in": "Welcome everyone in.",
  settings: "Make the space yours.",
  profile: "The people behind the community.",
}

export default function DashboardPage() {
  const { user, signOut, loading, clearMessages } = useAuth()
  const {
    loading: accessLoading,
    error: accessError,
    activeRelation,
    can,
    refresh: refreshAccess,
  } = useAccess()
  const isDesktop = useIsDesktop()
  const [mobileOpen, setMobileOpen] = useState(false)
  const [railCollapsed, setRailCollapsed] = useState(false)
  const sidebarOpen = isDesktop ? !railCollapsed : mobileOpen
  const toggleSidebar = () => {
    if (isDesktop) setRailCollapsed((c) => !c)
    else setMobileOpen((o) => !o)
  }
  const [profileOpen, setProfileOpen] = useState(false)
  const [communityId, setCommunityId] = useState<string | undefined>()
  const [community, setCommunity] = useState<{ id: string; member_count: number; name: string } | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [editingEvent, setEditingEvent] = useState<Event | null>(null)
  const [viewingEvent, setViewingEvent] = useState<Event | null>(null)
  const [eventFilters, setEventFilters] = useState<EventFilters>(DEFAULT_EVENT_FILTERS)
  const [cancelTarget, setCancelTarget] = useState<Event | null>(null)
  const [statsKey, setStatsKey] = useState(0)
  const [members, setMembers] = useState<Member[]>([])
  const [membersTotal, setMembersTotal] = useState(0)
  const [membersLoading, setMembersLoading] = useState(false)
  const [formSaving, setFormSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [inviteCopied, setInviteCopied] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [showShareOptions, setShowShareOptions] = useState(false)
  const [memberRefreshKey, setMemberRefreshKey] = useState(0)
  const [needsCommunity, setNeedsCommunity] = useState(false)
  const [existingApplication, setExistingApplication] = useState<CommunityApplicationData | null>(null)
  const [communityClosureBlocked, setCommunityClosureBlocked] = useState(false)
  const [communityData, setCommunityData] = useState<CommunityData>(initialCommunityData)
  const [communityStep, setCommunityStep] = useState<1 | 2>(1)
  const [communityCreating, setCommunityCreating] = useState(false)
  const [communityTermsAccepted, setCommunityTermsAccepted] = useState(false)
  const [communityError, setCommunityError] = useState<string | null>(null)
  const [communitySubmitError, setCommunitySubmitError] = useState<string | null>(null)
  const [membersError, setMembersError] = useState<string | null>(null)
  const [membersContactsWarning, setMembersContactsWarning] = useState(false)

  const location = useLocation()
  const navigate = useNavigate()
  const sectionFromPath = location.pathname.replace(/^\/dashboard\/?/, "").split("/")[0]
  const activeSection = navItems.some((item) => item.id === sectionFromPath) ? sectionFromPath : "dashboard"
  const setActiveSection = useCallback((section: string) => {
    if (section !== "events") setViewingEvent(null)
    navigate(section === "dashboard" ? "/dashboard" : `/dashboard/${section}`)
  }, [navigate])

  const visibleNavItems = useMemo(
    () => navItems.filter((item) => relationCanSeeSection(activeRelation, item.id)),
    [activeRelation],
  )

  useEffect(() => {
    if (accessLoading || !activeRelation) return
    if (!relationCanSeeSection(activeRelation, activeSection)) {
      const target = firstAllowedSection(activeRelation)
      navigate(target === "dashboard" ? "/dashboard" : `/dashboard/${target}`, { replace: true })
    }
  }, [accessLoading, activeRelation, activeSection, navigate])

  const activeCommunityId = activeRelation?.community.id ?? null

  // Refresh community details when access data genuinely changes, but never
  // reset open event forms/dialogs from this effect: access polling runs every
  // 30s and must be invisible while an organizer is editing.
  useEffect(() => {
    if (!activeRelation) return
    const c = activeRelation.community
    setCommunityId(c.id)
    setCommunity((prev) =>
      prev && prev.id === c.id && prev.name === c.name && prev.member_count === (c.member_count ?? 0)
        ? prev
        : { id: c.id, name: c.name, member_count: c.member_count ?? 0 },
    )
    setCommunityError(null)
    setCommunityClosureBlocked(Boolean(c.deletion_grace_started_at && !c.closed_at))
  }, [activeRelation])

  // Only close modals when the organizer actually switches community.
  useEffect(() => {
    if (!activeCommunityId) return
    setViewingEvent(null)
    setShowForm(false)
    setCancelTarget(null)
  }, [activeCommunityId])

  useEffect(() => {
    if (isDesktop) setMobileOpen(false)
  }, [isDesktop])

  useEffect(() => {
    if (!showShareOptions) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowShareOptions(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [showShareOptions])

  useEffect(() => {
    // Keep old `#events` links working.
    if (window.location.pathname !== "/dashboard") return
    const legacy = window.location.hash.replace(/^#\/?/, "")
    if (legacy && navItems.some((item) => item.id === legacy)) {
      navigate(`/dashboard/${legacy}`, { replace: true })
    }
  }, [navigate])

  const debouncedSearch = useDebouncedValue(eventFilters.search, 300)
  const eventQueryFilters = useMemo(
    () => ({ ...eventFilters, search: debouncedSearch }),
    [eventFilters, debouncedSearch],
  )
  const {
    events,
    total: eventsTotal,
    loading: eventsLoading,
    loadingMore: eventsLoadingMore,
    hasMore: eventsHasMore,
    error: eventsError,
    refresh: refreshEvents,
    createEvent,
    updateEvent,
    fetchNextPage,
  } = useEvents(communityId, eventQueryFilters)
  const {
    upcomingEvents,
    upcomingCount,
    upcomingLoading,
    upcomingError,
    activity,
    activityLoading,
    activityError,
    refresh: refreshOverview,
  } = useDashboardOverview(communityId, statsKey)

  // Only the owner may see member email addresses.
  const isCommunityOwner = activeRelation?.kind === "owner"
  const membersRequest = useRef(0)

  const loadMembers = useCallback(async (offset: number) => {
    if (!communityId) return
    const request = ++membersRequest.current
    setMembersLoading(true)
    setMembersError(null)
    setMembersContactsWarning(false)
    const [{ data, error, count }, contacts] = await Promise.all([
      supabase
        .from("community_members")
        .select("user_id, role, joined_at, profiles(username, first_name, last_name)", { count: "exact" })
        .eq("community_id", communityId)
        .order("joined_at", { ascending: false })
        .order("user_id")
        .range(offset, offset + MEMBERS_PAGE_SIZE - 1),
      isCommunityOwner ? fetchOrganizerContacts() : Promise.resolve(null),
    ])
    if (request !== membersRequest.current) return
    setMembersLoading(false)
    if (error) {
      setMembersError("We could not load your members. Please try again.")
      return
    }
    if (contacts && contacts.size === 0 && (count ?? 0) > 0) setMembersContactsWarning(true)
    const page: Member[] = (data ?? []).map((m: any) => {
      const contact = contacts?.get(m.user_id)
      // PostgREST returns an object for a single FK, but some queries
      // expose it as an array — handle both so names are never dropped.
      const profile = Array.isArray(m.profiles) ? m.profiles[0] : m.profiles
      return {
        user_id: m.user_id,
        role: m.role,
        joined_at: m.joined_at,
        email: contact?.email || null,
        username: profile?.username || contact?.username || null,
        first_name: profile?.first_name || contact?.first_name || null,
        last_name: profile?.last_name || contact?.last_name || null,
      }
    })
    setMembersTotal(count ?? page.length)
    setMembers((prev) => offset === 0 ? page : [...prev, ...page.filter((m) => !prev.some((p) => p.user_id === m.user_id))])
  }, [communityId, isCommunityOwner])

  useEffect(() => {
    if (activeSection !== "members") return
    setMembers([])
    void loadMembers(0)
  }, [activeSection, memberRefreshKey, loadMembers])

  // One object per edited event: a new one on every render would throw away what was typed.
  const editingForm = useMemo(() => (editingEvent ? eventToForm(editingEvent) : undefined), [editingEvent])

  const handleFormSave = async (data: EventFormData) => {
    if (!user) return
    setFormSaving(true)
    setFormError(null)
    const err = editingEvent
      ? await updateEvent(editingEvent.id, data)
      : await createEvent(data, user.id)
    if (err) {
      setFormError(err)
    } else {
      setShowForm(false)
      setEditingEvent(null)
      setStatsKey((k) => k + 1)
    }
    setFormSaving(false)
  }

  const handleEdit = (event: Event) => {
    if (!can("events.edit", event.id)) return
    if (!canEditEvent(event)) return
    setEditingEvent(event)
    setShowForm(true)
  }

  const handleCancelEvent = (id: string) => {
    if (!can("events.cancel", id)) return
    const target = events.find((e) => e.id === id)
    if (target && canCancelEvent(target)) setCancelTarget(target)
  }

  const handleViewDetail = (event: Event) => {
    setViewingEvent(event)
  }

  const handleDetailEdit = () => {
    if (!viewingEvent || !can("events.edit", viewingEvent.id)) return
    if (!canEditEvent(viewingEvent)) return
    setEditingEvent(viewingEvent)
    setViewingEvent(null)
    setShowForm(true)
  }

  const handleDetailCancel = () => {
    if (!viewingEvent || !can("events.cancel", viewingEvent.id)) return
    if (canCancelEvent(viewingEvent)) setCancelTarget(viewingEvent)
  }

  const handleCreateCommunity = async () => {
    if (!user) return
    setCommunitySubmitError(null)
    if (!communityTermsAccepted) {
      setCommunitySubmitError("Please accept the Privacy Policy and Terms of Service to continue.")
      return
    }
    setCommunityCreating(true)
    try {
      const token = (await supabase.auth.getSession()).data.session?.access_token
      if (!token) {
        setCommunitySubmitError("Your session expired. Please sign in again.")
        return
      }
      const { supabaseFetch } = await import("../supabase-fetch")

      // Record consent server-side before creating the community. Idempotent.
      const consentRes = await supabaseFetch("/functions/v1/record-consent", token, { source: "web" })
      if (!consentRes.ok) {
        setCommunitySubmitError("Could not record your agreement. Check your connection and try again.")
        return
      }

      const res = await supabaseFetch("/functions/v1/create-community", token,
        { ...communityData, community_name: communityData.community_name.trim() })
      const result = await res.json()
      if (!res.ok) {
        setCommunitySubmitError(result.error || "Failed to submit community application")
        return
      }

      if (result.pending) {
        // Fetch application to show WaitingForApproval
        const { data: app } = await supabase
          .from("community_applications")
          .select("*")
          .eq("user_id", user!.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle()

        setNeedsCommunity(false)
        if (app) setExistingApplication(app as CommunityApplicationData)
        return
      }

      setCommunityId(result.community_id)
      setCommunity({ id: result.community_id, name: communityData.community_name, member_count: 1 })
      setNeedsCommunity(false)
      setCommunityData(initialCommunityData)
      setCommunityStep(1)
    } catch {
      setCommunitySubmitError("Something went wrong. Please try again.")
    } finally {
      setCommunityCreating(false)
    }
  }

  if (accessLoading) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50">
        <div className="text-center">
          <svg className="mx-auto h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="mt-3 text-sm text-neutral-500">Loading your access…</p>
        </div>
      </div>
    )
  }

  if (accessError) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50 p-6">
        <div role="alert" className="chigzo-card chigzo-card-shadow w-full max-w-sm p-6 text-center">
          <p className="text-sm text-red-600">{accessError}</p>
          <div className="mt-5 flex flex-col gap-2">
            <button type="button" onClick={() => void refreshAccess()} className="chigzo-btn chigzo-btn-primary w-full">
              Try again
            </button>
            <button type="button" onClick={() => void signOut()} className="chigzo-btn chigzo-btn-outline w-full">
              Sign out
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!activeRelation) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50 p-6">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-sm p-6 text-center">
          <h1 className="font-display text-lg font-bold text-cluvo-primary">No community access</h1>
          <p className="mt-2 text-sm text-neutral-600">
            Your account doesn&apos;t have access to any community on the organizer portal. Ask a community owner to grant access, or sign in with another account.
          </p>
          <button type="button" onClick={() => void signOut()} className="chigzo-btn chigzo-btn-outline mt-5 w-full">
            Sign out
          </button>
        </div>
      </div>
    )
  }

  if (communityClosureBlocked) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50 p-6">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-md p-6 text-center">
          <h1 className="font-display text-lg font-bold text-neutral-900">This community is scheduled for closure</h1>
          <p className="mt-2 text-sm text-neutral-600">
            Management is disabled while the community is in closure grace. An admin can cancel this from the admin panel.
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => signOut()}
              className="chigzo-btn chigzo-btn-outline w-full"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (existingApplication && !communityId) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-neutral-50 p-4 sm:p-8">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-lg p-6">
          <WaitingForApproval
            application={existingApplication}
            onSignOut={() => signOut()}
            onReapply={(app) => {
              setCommunityData({
                community_name: app.community_name,
                category: app.category,
                description: app.description,
                city: app.city,
                state: app.state,
                country: app.country,
                contact_email: app.contact_email,
                contact_phone: app.contact_phone,
                rules: app.rules,
                tags: app.tags || [],
                visibility: "public",
                agree18: true,
                agreeContent: true,
              })
              setExistingApplication(null)
              setNeedsCommunity(true)
            }}
            onRefresh={async () => {
              const [commRes, appRes] = await Promise.all([
                supabase.from("communities").select("id, name, member_count, deletion_grace_started_at, closed_at").eq("owner_id", user!.id).maybeSingle(),
                supabase.from("community_applications").select("*").eq("user_id", user!.id).order("created_at", { ascending: false }).limit(1).maybeSingle(),
              ])
              if (commRes.data) {
                setCommunityId((commRes.data as any).id)
                setCommunity(commRes.data as any)
                setExistingApplication(null)
              } else if (appRes.data) {
                setExistingApplication(appRes.data as CommunityApplicationData)
              }
            }}
          />
        </div>
      </div>
    )
  }

  if (needsCommunity) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-neutral-50 p-4 sm:p-8">
        <div className="w-full max-w-2xl">
          <div className="chigzo-card chigzo-card-shadow p-5 sm:p-8">
            <div className="mb-1 flex items-center justify-between gap-4">
              <h2 className="font-display text-[26px] font-bold leading-tight tracking-[-0.045em] text-cluvo-primary">Create Your Community</h2>
              <button
                type="button"
                onClick={() => signOut()}
                className="shrink-0 text-xs font-medium text-neutral-500 transition hover:text-cluvo-primary"
              >
                Sign out
              </button>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-neutral-500">
              Welcome! Submit your community details to get started. Our team will review and verify your community.
            </p>
            <div className="mt-5 flex gap-1.5">
              <span className={`h-1 flex-1 rounded-full ${communityStep === 1 ? "bg-cluvo-primary" : "bg-neutral-200"}`} />
              <span className={`h-1 flex-1 rounded-full ${communityStep === 2 ? "bg-cluvo-primary" : "bg-neutral-200"}`} />
            </div>
            <div className="mt-6">
              <CommunityDetailsForm
                data={communityData}
                onChange={(data) => {
                  setCommunityData(data)
                  if (communitySubmitError) setCommunitySubmitError(null)
                }}
                checkName={async (name) => {
                  try {
                    const { supabaseFetchNoAuth } = await import("../supabase-fetch")
                    const res = await supabaseFetchNoAuth("/functions/v1/check-community-name", { name })
                    return (await res.json()).available === true
                  } catch { return true }
                }}
                checkEmail={async (email) => {
                  try {
                    const { supabaseFetchNoAuth } = await import("../supabase-fetch")
                    const res = await supabaseFetchNoAuth("/functions/v1/check-community-email", { email })
                    return (await res.json()).available === true
                  } catch { return true }
                }}
                step={communityStep}
              />
            </div>
            <div className="mt-5">
              <TermsCheckbox value={communityTermsAccepted} onChange={setCommunityTermsAccepted} />
            </div>
            {communitySubmitError && (
              <div
                role="alert"
                className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600"
              >
                {communitySubmitError}
              </div>
            )}
            <div className="mt-6 flex items-center justify-between">
              {communityStep === 2 && (
                <button type="button" onClick={() => { setCommunityStep(1); setCommunitySubmitError(null) }}
                  className="text-sm text-neutral-500 hover:text-neutral-700">&larr; Back</button>
              )}
              <div className="flex-1" />
              {communityStep === 1 ? (
                <button type="button" onClick={() => {
                  const missing = missingCommunityFields(communityData).step1
                  if (missing.length > 0) {
                    setCommunitySubmitError(`Complete required fields: ${missing.join(", ")}`)
                    return
                  }
                  setCommunitySubmitError(null)
                  setCommunityStep(2)
                }} className="chigzo-btn chigzo-btn-primary">
                  Next
                </button>
              ) : (
                <button type="button" onClick={handleCreateCommunity} disabled={communityCreating || !communityTermsAccepted || missingCommunityFields(communityData).step2.length > 0}
                  className="chigzo-btn chigzo-btn-primary disabled:opacity-50">
                  {communityCreating ? "Submitting for Review..." : "Submit for Verification"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-dvh bg-neutral-50">
      {/* Sidebar overlay on mobile */}
      {!isDesktop && mobileOpen && (
        <div
          className="fixed inset-0 z-20 bg-[#0f2a24]/40 backdrop-blur-[2px] lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed left-0 top-0 z-30 flex h-dvh flex-col bg-cluvo-primary text-white shadow-[12px_0_40px_-24px_rgba(15,42,36,0.55)] transition-all duration-300 ease-in-out ${
          isDesktop || mobileOpen ? "overflow-visible" : "overflow-hidden"
        } ${
          isDesktop
            ? `translate-x-0 ${railCollapsed ? "lg:w-[72px]" : "lg:w-[232px]"}`
            : mobileOpen
              ? "w-[232px]"
              : "w-0 -translate-x-full"
        }`}
      >
        {/* Logo */}
        <div className="flex h-20 shrink-0 items-center justify-between px-5">
          {sidebarOpen && (
            <div className="flex flex-col">
              <BrandLogo height={22} variant="light" />
              <span className="mt-1 text-[10px] font-medium tracking-wide text-white/70">
                Connecting communities
              </span>
            </div>
          )}
          <button
            onClick={toggleSidebar}
            className={`rounded-lg p-1.5 text-white/55 transition hover:bg-white/10 hover:text-white ${
              sidebarOpen ? "" : "mx-auto"
            }`}
            aria-label="Toggle sidebar"
          >
            <svg className={`h-5 w-5 transition-transform ${sidebarOpen ? "" : "rotate-180"}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
            </svg>
          </button>
        </div>

        <div className="shrink-0 pb-2">
          <CommunitySwitcher
            collapsed={!sidebarOpen}
            onBeforeSwitch={() => {
              setViewingEvent(null)
              setShowForm(false)
              setCancelTarget(null)
              setProfileOpen(false)
            }}
          />
        </div>

        {/* Navigation */}
        <nav className={`chigzo-scrollbar flex-1 space-y-1 overflow-y-auto overflow-x-hidden py-3 ${sidebarOpen ? "px-3.5" : "px-2"}`}>
          {visibleNavItems.map((item) => (
            <button
              key={item.id}
              onClick={() => {
                setActiveSection(item.id)
                if (!isDesktop) setMobileOpen(false)
              }}
              data-active={activeSection === item.id}
              aria-current={activeSection === item.id ? "page" : undefined}
              className={`chigzo-nav-item ${sidebarOpen ? "" : "justify-center px-0"}`}
              aria-label={item.label}
              title={sidebarOpen ? undefined : item.label}
            >
              <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
              </svg>
              {sidebarOpen && <span>{item.label}</span>}
            </button>
          ))}
        </nav>

        {/* Bottom */}
        <div className="shrink-0 border-t border-white/10 px-3.5 pt-4 pb-[calc(1rem_+_env(safe-area-inset-bottom))]">
          {sidebarOpen && (
            <div className="relative">
              <button
                onClick={() => setProfileOpen(!profileOpen)}
                className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm transition-colors hover:bg-white/10"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-xs font-bold text-white ring-1 ring-white/15">
                  {user?.email?.charAt(0).toUpperCase() || "U"}
                </div>
                <div className="min-w-0 flex-1 truncate">
                  <p className="truncate text-xs font-semibold text-white/90">{user?.email}</p>
                  <p className="text-[11px] text-white/70">{relationDisplayName(activeRelation)}</p>
                </div>
              </button>

              {profileOpen && (
                <div className="absolute bottom-full left-0 mb-2 w-full rounded-xl border border-neutral-200 bg-white p-1 shadow-lg">
                  <button
                    onClick={() => { signOut(); setProfileOpen(false) }}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-red-600 transition hover:bg-red-50"
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                    </svg>
                    Sign Out
                  </button>
                </div>
              )}
            </div>
          )}
          {!sidebarOpen && (
            <button
              onClick={toggleSidebar}
              className="flex w-full items-center justify-center rounded-lg px-3 py-2 text-white/55 transition hover:bg-white/10 hover:text-white"
              title="Expand sidebar"
              aria-label="Expand sidebar"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
              </svg>
            </button>
          )}
        </div>
      </aside>

      {/* Main content */}
      <main className={`flex min-w-0 flex-1 flex-col transition-all duration-300 ${
        isDesktop ? (railCollapsed ? "lg:pl-[72px]" : "lg:pl-[232px]") : "pl-0"
      }`}>
        {/* Top bar */}
        <header className="flex h-20 shrink-0 items-center justify-between border-b border-neutral-200 bg-white px-5 sm:px-10">
          <div className="flex min-w-0 items-center gap-4">
            <button
              onClick={toggleSidebar}
              className="rounded-lg p-1.5 text-neutral-500 transition hover:bg-neutral-100 hover:text-neutral-800 lg:hidden"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <div className="min-w-0">
              <h2 className="truncate font-display text-base font-bold capitalize tracking-tight text-cluvo-primary">
                {activeSection}
              </h2>
              {!isDesktop && (
                <p className="truncate text-[11px] text-neutral-500">
                  {activeRelation.community.name} · {relationDisplayName(activeRelation)}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3">
            {!isDesktop && <BrandLogo height={20} />}
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-cluvo-soft text-xs font-bold text-cluvo-primary ring-1 ring-neutral-200">
              {user?.email?.charAt(0).toUpperCase() || "U"}
            </div>
          </div>
        </header>

        {/* Content area */}
        <div className="chigzo-scrollbar flex-1 overflow-y-auto px-5 pt-8 pb-[calc(2rem_+_env(safe-area-inset-bottom))] sm:px-10 sm:pt-10 sm:pb-[calc(2.5rem_+_env(safe-area-inset-bottom))]">
          <div className="mx-auto w-full max-w-[1180px]">
          {activeSection !== "dashboard" && !(activeSection === "events" && viewingEvent) && (
            <div className="mb-7">
              <h1 className="chigzo-page-title">{navItems.find((i) => i.id === activeSection)?.label ?? activeSection}</h1>
              <p className="chigzo-page-subtitle">{sectionSubtitles[activeSection] ?? ""}</p>
            </div>
          )}
          {activeSection === "dashboard" && (
            <div>
              <h1 className="chigzo-page-title">Welcome to chigzo</h1>
              <p className="chigzo-page-subtitle max-w-xl">
                Your community dashboard is ready. Start managing your events, members, and settings from here.
              </p>

              <div className="mt-7 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                <div className="chigzo-card p-5 sm:p-6">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-[13px] font-medium text-neutral-500">Total Members</p>
                    <svg className="h-[18px] w-[18px] text-cluvo-secondary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a4 4 0 00-3-3.87M9 20H4v-2a4 4 0 013-3.87m6-1.13a4 4 0 100-8 4 4 0 000 8zm6 1a3 3 0 100-6" />
                    </svg>
                  </div>
                  {communityError ? (
                    <p className="mt-3 text-sm text-red-500">{communityError}</p>
                  ) : (
                    <p className="mt-2 font-display text-[28px] font-bold leading-none text-neutral-800">{community?.member_count ?? 0}</p>
                  )}
                </div>

                <div className="chigzo-card p-5 sm:p-6">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-[13px] font-medium text-neutral-500">Upcoming Events</p>
                    <svg className="h-[18px] w-[18px] text-cluvo-secondary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                  </div>
                  {upcomingError ? (
                    <p className="mt-3 text-sm text-red-500">{upcomingError}</p>
                  ) : (
                    <p className="mt-2 font-display text-[28px] font-bold leading-none text-neutral-800">{upcomingCount}</p>
                  )}
                </div>

                <div className="chigzo-card p-5 sm:p-6">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-[13px] font-medium text-neutral-500">Total Events</p>
                    <svg className="h-[18px] w-[18px] text-cluvo-secondary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15 5v2m0 4v2m0 4v2M5 5h9a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z" />
                    </svg>
                  </div>
                  {eventsError ? (
                    <p className="mt-3 text-sm text-red-500">{eventsError}</p>
                  ) : (
                    <p className="mt-2 font-display text-[28px] font-bold leading-none text-neutral-800">{events.length}</p>
                  )}
                </div>
              </div>

              <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
                <section className="chigzo-card p-6 sm:p-7">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3 className="font-display text-[17px] font-bold text-neutral-800">Upcoming events</h3>
                    <button
                      type="button"
                      onClick={() => { setViewingEvent(null); setActiveSection("events") }}
                      className="text-xs font-semibold text-cluvo-secondary transition-colors hover:text-cluvo-primary"
                    >
                      View all
                    </button>
                  </div>

                  {upcomingError ? (
                    <div className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-center">
                      <p className="text-xs text-red-600">{upcomingError}</p>
                      <button
                        type="button"
                        onClick={refreshOverview}
                        className="mt-2 text-xs font-semibold text-red-700 underline hover:text-red-800"
                      >
                        Try again
                      </button>
                    </div>
                  ) : upcomingLoading ? (
                    <div className="mt-4 space-y-3">
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="h-14 animate-pulse rounded-xl bg-neutral-100" />
                      ))}
                    </div>
                  ) : upcomingEvents.length === 0 ? (
                    <div className="mt-5 flex flex-col items-center justify-center rounded-xl border border-dashed border-neutral-200 bg-neutral-50/70 px-6 py-10 text-center">
                      <span className="chigzo-icon-tile">
                        <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                        </svg>
                      </span>
                      <h4 className="mt-4 font-display text-base font-bold text-neutral-800">No events on the horizon yet</h4>
                      <p className="mt-1 max-w-xs text-xs leading-relaxed text-neutral-500">
                        When you&apos;re ready to plan a gathering, explore the Events area.
                      </p>
                    </div>
                  ) : (
                    <ul className="mt-3 divide-y divide-neutral-200">
                      {upcomingEvents.map((event) => {
                        const start = new Date(event.start_date)
                        const month = start.toLocaleDateString("en-US", { month: "short" }).toUpperCase()
                        const day = start.toLocaleDateString("en-US", { day: "numeric" })
                        const time = start.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
                        const status = upcomingStatus(event.status)
                        return (
                          <li key={event.id}>
                            <button
                              type="button"
                              onClick={() => { setViewingEvent(event); setActiveSection("events") }}
                              className="group flex w-full items-center gap-3 rounded-lg px-1 py-3 text-left transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary/40"
                            >
                              <span className="flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl bg-cluvo-soft text-cluvo-primary">
                                <span className="text-[9px] font-bold leading-none tracking-wide">{month}</span>
                                <span className="mt-1 text-sm font-bold leading-none">{day}</span>
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-semibold text-neutral-800 transition-colors group-hover:text-cluvo-primary">
                                  {event.title}
                                </span>
                                <span className="mt-0.5 block truncate text-xs text-neutral-500">
                                  {time}{event.location ? ` · ${event.location}` : ""}
                                </span>
                              </span>
                              <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${status.className}`}>
                                {status.label}
                              </span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </section>

                <section className="chigzo-card p-6 sm:p-7">
                  <h3 className="font-display text-[17px] font-bold text-neutral-800">Getting started</h3>
                  <ul className="mt-2 divide-y divide-neutral-200">
                    {["Explore your dashboard", "Share your community details", "Plan your first event"].map((label, index) => (
                      <li key={label} className="flex items-center gap-3 py-4 text-xs font-semibold text-neutral-500 last:pb-1">
                        <span
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            index === 0
                              ? "border-cluvo-secondary bg-cluvo-secondary text-white"
                              : "border-neutral-300"
                          }`}
                        >
                          {index === 0 && (
                            <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                            </svg>
                          )}
                        </span>
                        {label}
                      </li>
                    ))}
                  </ul>
                </section>
              </div>

              <section className="chigzo-card mt-5 p-6 sm:p-7">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h3 className="font-display text-[17px] font-bold text-neutral-800">Recent activity</h3>
                  {activity.length > 0 && <span className="chigzo-eyebrow">Latest</span>}
                </div>

                {activityError ? (
                  <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
                    <p className="text-xs text-red-600">{activityError}</p>
                    <button
                      type="button"
                      onClick={refreshOverview}
                      className="shrink-0 text-xs font-semibold text-red-700 underline hover:text-red-800"
                    >
                      Try again
                    </button>
                  </div>
                ) : activityLoading ? (
                  <div className="mt-4 space-y-3">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="h-9 animate-pulse rounded-lg bg-neutral-100" />
                    ))}
                  </div>
                ) : activity.length === 0 ? (
                  <p className="mt-2 text-[13px] leading-relaxed text-neutral-500">
                    No registrations or check-ins yet. Activity will appear here as people join your events.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-neutral-200">
                    {activity.map((item) => (
                      <li key={item.id} className="flex items-start gap-3 py-3">
                        <span
                          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                            item.kind === "check-in" ? "bg-green-100 text-green-700" : "bg-cluvo-soft text-cluvo-primary"
                          }`}
                        >
                          {item.kind === "check-in" ? (
                            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                            </svg>
                          ) : (
                            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M15 5v2m0 4v2m0 4v2M5 5h9a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z" />
                            </svg>
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[13px] leading-snug text-neutral-600">
                            <span className="font-semibold text-neutral-800">{item.attendee}</span>{" "}
                            {item.kind === "check-in" ? "checked in at" : "registered for"}{" "}
                            <span className="font-semibold text-neutral-800">{item.eventTitle}</span>
                          </span>
                          <span className="mt-0.5 block text-[11px] text-neutral-500">{relativeTime(item.at)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
          {activeSection === "events" && (
            viewingEvent ? (
              <EventDetail
                event={viewingEvent}
                onEdit={handleDetailEdit}
                onCancel={handleDetailCancel}
                onClose={() => setViewingEvent(null)}
                onCheckIn={() => { setViewingEvent(null); setActiveSection("check-in") }}
              />
            ) : (
              <EventList
                events={events}
                loading={eventsLoading}
                loadingMore={eventsLoadingMore}
                hasMore={eventsHasMore}
                error={eventsError}
                filters={eventFilters}
                onFiltersChange={setEventFilters}
                total={eventsTotal}
                searching={eventFilters.search !== debouncedSearch}
                onLoadMore={fetchNextPage}
                onRetry={refreshEvents}
                onView={handleViewDetail}
                onEdit={handleEdit}
                onCancel={handleCancelEvent}
                onCreate={() => { setEditingEvent(null); setShowForm(true) }}
              />
            )
          )}
          {activeSection === "coupons" && (
            <CouponsPage />
          )}
          {activeSection === "members" && (
            <div>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="font-display text-base font-bold tracking-[-0.03em] text-neutral-800">Members ({membersTotal})</h3>
                  <p className="mt-1 text-[13px] text-neutral-500">Users who follow your community.</p>
                </div>
                <div className="flex flex-col items-end">
                <div className="relative">
                  <button
                    aria-haspopup="menu"
                    aria-expanded={showShareOptions}
                    onClick={async () => {
                      if (!communityId) return;
                      const url = `${shareBase()}communities/${communityId}`;
                      if (navigator.share && isMobileDevice()) {
                        try {
                          await navigator.share({ title: 'Join my community on chigzo', url });
                        } catch {
                          // user cancelled — do nothing
                        }
                      } else {
                        setInviteError(null)
                        setShowShareOptions(!showShareOptions);
                      }
                    }}
                    className={`chigzo-btn ${inviteCopied ? 'bg-green-700 text-white' : 'chigzo-btn-primary'}`}
                  >
                    {inviteCopied ? (
                      <>
                        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                        Copied!
                      </>
                    ) : (
                      <>
                        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z" />
                        </svg>
                        Invite
                      </>
                    )}
                  </button>

                  {showShareOptions && (
                    <>
                      <div className="fixed inset-0 z-40" onClick={() => { setShowShareOptions(false); setInviteError(null) }} />
                      <div className="absolute right-0 top-full z-50 mt-2 w-48 chigzo-card shadow-lg" role="menu" aria-label="Share community">
                      <div className="p-1.5" role="none">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            if (!communityId) return;
                            const url = encodeURIComponent(`${shareBase()}communities/${communityId}`);
                            window.open(`https://wa.me/?text=${url}`, '_blank');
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
                            if (!communityId) return;
                            window.location.href = `mailto:?subject=${encodeURIComponent('Join my community on chigzo')}&body=${encodeURIComponent(`${shareBase()}communities/${communityId}`)}`;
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
                            if (!communityId) return;
                            const ok = await copyText(`${shareBase()}communities/${communityId}`);
                            if (!ok) {
                              setInviteError("Couldn't copy the link. Please copy it manually.");
                              return;
                            }
                            setInviteError(null);
                            setInviteCopied(true);
                            setShowShareOptions(false);
                            setTimeout(() => setInviteCopied(false), 2000);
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
                {inviteError && (
                  <p role="alert" className="mt-1 max-w-xs text-right text-xs text-red-600">{inviteError}</p>
                )}
                </div>
              </div>
              {membersContactsWarning && (
                <div role="status" className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  <span>Couldn't load member email addresses. Names and roles are still available.</span>
                  <button type="button" onClick={() => setMemberRefreshKey((k) => k + 1)} className="shrink-0 font-semibold underline">
                    Retry
                  </button>
                </div>
              )}
              {membersLoading && members.length === 0 ? (
                <div className="flex items-center justify-center py-20">
                  <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                  </svg>
                </div>
              ) : membersError ? (
                <div className="mt-6 rounded-xl border border-red-200 bg-red-50 p-8 text-center">
                  <p className="text-sm text-red-600">{membersError}</p>
                  <button onClick={() => setMemberRefreshKey((k) => k + 1)} className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700">
                    Retry
                  </button>
                </div>
              ) : members.length === 0 ? (
                <div className="chigzo-card mt-6 p-8 text-center">
                  <p className="text-sm text-neutral-500">No members yet.</p>
                </div>
              ) : (
                <>
                  <div className="chigzo-card mt-6 hidden overflow-x-auto md:block">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-neutral-200 bg-neutral-50">
                          <th className="px-4 py-3 font-medium text-neutral-600">Username</th>
                          <th className="px-4 py-3 font-medium text-neutral-600">Role</th>
                          <th className="px-4 py-3 font-medium text-neutral-600">Joined</th>
                          <th className="px-4 py-3" />
                        </tr>
                      </thead>
                      <tbody>
                        {members.map((m) => (
                          <MemberRow
                            key={m.user_id}
                            member={m}
                            currentUserId={user!.id}
                            communityId={communityId!}
                            onRemoved={() => setMemberRefreshKey((k) => k + 1)}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-6 space-y-2 md:hidden">
                    {members.map((m) => (
                      <MemberRow
                        key={m.user_id}
                        card
                        member={m}
                        currentUserId={user!.id}
                        communityId={communityId!}
                        onRemoved={() => setMemberRefreshKey((k) => k + 1)}
                      />
                    ))}
                  </div>
                  {members.length < membersTotal && (
                    <div className="mt-4 text-center">
                      <p className="text-xs text-neutral-500">Showing {members.length} of {membersTotal}</p>
                      <button type="button" disabled={membersLoading} onClick={() => void loadMembers(members.length)} className="chigzo-btn mt-2 border border-neutral-200 disabled:opacity-50">
                        {membersLoading ? "Loading…" : "Load more"}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {activeSection === "access" && activeRelation.kind === "owner" && communityId && (
            <AccessPage communityId={communityId} />
          )}
          {activeSection === "media" && (
            <MediaSection communityId={communityId} />
          )}
          {activeSection === "payout" && (
            <PayoutSection communityId={communityId} />
          )}
          {activeSection === "check-in" && (
            <Suspense fallback={<SectionLoader label="Loading check-in..." />}>
              <CheckInPage communityId={communityId} />
            </Suspense>
          )}
          {activeSection === "settings" && (
            <SettingsPage communityId={communityId} />
          )}
          {activeSection === "profile" && <ProfileSection />}
          </div>
        </div>
      </main>

      {/* Event Form Modal */}
      {showForm && (
        <Suspense fallback={<ModalLoader label="Loading event form..." />}>
          <EventForm
            initial={editingForm}
            communityId={communityId}
            eventId={editingEvent?.id}
            bookings={editingEvent?.booked_count ?? 0}
            saving={formSaving}
            error={formError}
            onSave={handleFormSave}
            onClose={() => { setShowForm(false); setEditingEvent(null); setFormError(null) }}
          />
        </Suspense>
      )}
      {/* Cancel Event Confirmation */}
      {cancelTarget && (
        <CancelEventConfirmDialog
          event={cancelTarget}
          onClose={() => setCancelTarget(null)}
          onCancelled={() => {
            refreshEvents()
            setStatsKey((k) => k + 1)
            if (viewingEvent?.id === cancelTarget.id) setViewingEvent(null)
            setCancelTarget(null)
          }}
        />
      )}
    </div>
  )
}

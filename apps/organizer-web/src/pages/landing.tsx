import { lazy, Suspense, useState, useEffect, useRef } from "react"
import { Link } from "react-router-dom"
import { BrandLogo } from "ui"
import { supabase } from "../supabase"
import { useAuth } from "../auth-context"
import EmailFirst from "../components/email-first"
import OrganizerConsentGate from "../components/organizer-consent-gate"
import WaitingForApproval, { type CommunityApplicationData } from "../components/waiting-for-approval"
import type { CommunityData } from "../components/community-details-form"
import { takePostLoginPath } from "../lib/post-login"
import { SectionLoader } from "../components/loaders"

const NewUserFlow = lazy(() => import("../components/new-user-flow"))

type Flow = "auth" | "new" | "consent" | "waiting_approval"

const features = [
  {
    svg: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
    title: "Communities",
    desc: "Create and manage your own communities with ease.",
  },
  {
    svg: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
    title: "Events & Ticketing",
    desc: "Host events with ticketing, capacity controls, and QR check-in.",
  },
  {
    svg: "M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z",
    title: "Members",
    desc: "Invite members, assign roles, and grow your community.",
  },
  {
    svg: "M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z",
    title: "Media & Gallery",
    desc: "Share photos, videos, and galleries with your community.",
  },
  {
    svg: "M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z",
    title: "Payments & Payouts",
    desc: "Collect payments and get payouts directly to your account.",
  },
  {
    svg: "M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z",
    title: "Analytics",
    desc: "Track attendance, revenue, and growth insights.",
  },
]

export default function LandingPage() {
  const { signOut, user, loading } = useAuth()
  const [flow, setFlow] = useState<Flow>("auth")
  const [checkingSession, setCheckingSession] = useState(true)
  const [existingApplication, setExistingApplication] = useState<CommunityApplicationData | null>(null)
  const [reapplyData, setReapplyData] = useState<CommunityData | undefined>(undefined)
  const decidedForUserRef = useRef<string | null>(null)
  const runIdRef = useRef(0)

  const userId = user?.id

  useEffect(() => {
    // Wait for the auth provider to settle: an OAuth return populates the
    // session asynchronously (onAuthStateChange), so a one-shot getUser() can
    // still see a stale/previous user and mis-route.
    if (loading) return

    const isOAuthReturn = new URLSearchParams(window.location.search).get("oauth") === "1"

    if (!userId) {
      decidedForUserRef.current = null
      if (isOAuthReturn) history.replaceState({}, "", window.location.pathname)
      setCheckingSession(false)
      return
    }

    // Decide once per user id. Keying on the id (not the user object) is what
    // makes an OAuth return work: onAuthStateChange emits SIGNED_IN and then the
    // mount getUser() resolves with a *new* user object for the same id, so
    // depending on the object would re-run this effect and cancel the in-flight
    // role query — leaving the spinner stuck forever. runId discards a stale
    // query result if the user changes mid-flight (no cleanup cancellation, so
    // React StrictMode's synthetic remount cannot strand the spinner either).
    if (decidedForUserRef.current === userId) return
    decidedForUserRef.current = userId
    const runId = ++runIdRef.current

    ;(async () => {
      history.replaceState({}, "", window.location.pathname)
      // Owning a community is the organizer signal. Check the array (limit 1)
      // rather than maybeSingle(), which errors if an owner ever had 2+ rows.
      const { data: communityRes, error: commError } = await supabase
        .from("communities")
        .select("id")
        .eq("owner_id", userId)
        .limit(1)
      if (runId !== runIdRef.current) return
      let ownsCommunity = Array.isArray(communityRes) && communityRes.length > 0
      if (!ownsCommunity) {
        try {
          const { data: { session } } = await supabase.auth.getSession()
          if (session?.access_token) {
            const { checkOrganizerSession } = await import("../supabase-fetch")
            const verdict = await checkOrganizerSession(session.access_token)
            if (verdict.organizer) ownsCommunity = true
          }
        } catch {
          // ignore fallback error — treated as no organizer access below
        }
      }
      void commError
      if (ownsCommunity) {
        // Organizer consent gate: existing organizers must have a consent
        // record for the CURRENT policy version before entering the dashboard
        // (closes the "existing organizer skips the terms checkbox" bypass).
        let upToDate = false
        try {
          const { data: { session } } = await supabase.auth.getSession()
          if (session?.access_token) {
            const { env } = await import("../config")
            const res = await fetch(`${env.supabaseUrl}/functions/v1/record-consent`, {
              method: "GET",
              headers: { Authorization: `Bearer ${session.access_token}` },
            })
            if (res.ok) {
              const data = await res.json().catch(() => ({}))
              upToDate = data?.upToDate === true
            } else {
              // Server reachable but rejected — treat as not up to date so
              // the user can re-accept (record-consent POST is idempotent).
              upToDate = false
            }
          }
        } catch {
          // Network error: fail open to the dashboard to avoid locking the
          // organizer out offline. Server-side booking/payment functions
          // still enforce the presence of a consent record.
          upToDate = true
        }
        if (runId !== runIdRef.current) return
        if (upToDate) {
          window.location.href = takePostLoginPath()
          return
        }
        setFlow("consent")
        setCheckingSession(false)
        return
      }
      // Not an organizer yet — check if they have a submitted community application under review
      const { data: application } = await supabase
        .from("community_applications")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle()

      if (runId !== runIdRef.current) return

      if (application) {
        setExistingApplication(application as CommunityApplicationData)
        if (application.status === "pending" || application.status === "rejected") {
          setFlow("waiting_approval")
          setCheckingSession(false)
          return
        }
      }

      setFlow("new")
      setCheckingSession(false)
    })().catch(() => {
      if (runId === runIdRef.current) setCheckingSession(false)
    })
  }, [userId, loading])

  if (checkingSession) {
    return (
      <div className="flex h-dvh items-center justify-center bg-cluvo-primary">
        <svg className="h-8 w-8 animate-spin text-white" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  return (
    <div className="min-h-dvh bg-neutral-50">
      <div className="flex min-h-dvh flex-col lg:flex-row">
        <div className={`relative hidden overflow-hidden bg-cluvo-primary p-14 lg:w-[54%] lg:flex-col lg:justify-between ${flow === "auth" ? "lg:flex" : ""}`}>
          <div className="pointer-events-none absolute -right-24 -top-24 h-80 w-80 rounded-full bg-white/5" />
          <div className="pointer-events-none absolute -bottom-32 -left-16 h-96 w-96 rounded-full bg-cluvo-secondary/30 blur-2xl" />

          <div className="relative">
            <BrandLogo variant="light" height={28} />
            <p className="mt-2 text-[11px] font-medium tracking-[0.08em] text-white/70">
              Connecting communities
            </p>
          </div>

          <div className="relative max-w-lg">
            <span className="chigzo-eyebrow text-white/70">Made for organizers</span>
            <h1 className="mt-6 font-display text-[42px] font-bold leading-[1.08] tracking-[-0.045em] text-white xl:text-[54px]">
              Bring your community together.
            </h1>
            <p className="mt-5 max-w-md text-sm leading-relaxed text-white/60">
              One calm home for your events, members, media, and payouts. Built for the people who bring people together.
            </p>

            <div className="mt-9 flex flex-wrap items-center gap-x-8 gap-y-3 text-xs font-medium text-white/55">
              <span className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c97858]" />
                Events &amp; ticketing
              </span>
              <span className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c97858]" />
                Members &amp; media
              </span>
              <span className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full bg-[#c97858]" />
                Payouts &amp; check-in
              </span>
            </div>
          </div>

          <p className="relative text-xs text-white/70">
            Made for the people who bring people together.
          </p>
        </div>

        <div className="flex w-full flex-1 items-center justify-center px-5 py-10 sm:px-10 lg:min-h-dvh">
          <div className={`w-full ${flow === "auth" ? "max-w-md" : "max-w-2xl"}`}>
            <div className={`mb-8 flex flex-col items-center text-center ${flow === "auth" ? "lg:hidden" : ""}`}>
              <BrandLogo height={34} />
              <p className="mt-2 text-[11px] font-medium tracking-[0.08em] text-neutral-500">Connecting communities</p>
            </div>

            {user && (
              <div className="mb-4 flex items-center justify-end gap-3 px-1">
                <span className="truncate text-xs text-neutral-500">Signed in as {user.email}</span>
                <button
                  type="button"
                  onClick={() => { signOut(); setFlow("auth") }}
                  className="text-xs text-neutral-500 transition hover:text-cluvo-primary"
                >
                  Sign out
                </button>
              </div>
            )}

            <div className="chigzo-card chigzo-card-shadow p-6 sm:p-8">
                {flow === "auth" && <EmailFirst />}
                {flow === "new" && (
                  <Suspense fallback={<SectionLoader label="Preparing your community form..." />}>
                    <NewUserFlow
                      onBack={() => setFlow("auth")}
                      initialData={reapplyData}
                      onSubmitted={async () => {
                        if (!userId) return
                        const { data: app } = await supabase
                          .from("community_applications")
                          .select("*")
                          .eq("user_id", userId)
                          .order("created_at", { ascending: false })
                          .limit(1)
                          .maybeSingle()
                        if (app) {
                          setExistingApplication(app as CommunityApplicationData)
                          setFlow("waiting_approval")
                        }
                      }}
                    />
                  </Suspense>
                )}
                {flow === "waiting_approval" && existingApplication && (
                  <WaitingForApproval
                    application={existingApplication}
                    onSignOut={() => {
                      signOut()
                      setFlow("auth")
                    }}
                    onReapply={(app) => {
                      setReapplyData({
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
                      setFlow("new")
                    }}
                    onRefresh={async () => {
                      if (!userId) return
                      const [commRes, appRes] = await Promise.all([
                        supabase.from("communities").select("id").eq("owner_id", userId).limit(1),
                        supabase.from("community_applications").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle(),
                      ])
                      if (commRes.data && commRes.data.length > 0) {
                        window.location.href = takePostLoginPath()
                      } else if (appRes.data) {
                        setExistingApplication(appRes.data as CommunityApplicationData)
                      }
                    }}
                  />
                )}
                {flow === "consent" && (
                  <OrganizerConsentGate onBack={() => setFlow("auth")} />
                )}
            </div>
          </div>
        </div>
      </div>

      <FeaturesSection />
      <LegalFooter />
    </div>
  )
}

function LegalFooter() {
  return (
    <div className="border-t border-neutral-200 bg-neutral-50 px-6 pt-8 pb-[calc(2rem_+_env(safe-area-inset-bottom))]">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 text-[13px] text-neutral-500 sm:flex-row">
        <span>&copy; {new Date().getFullYear()} chigzo</span>
        <div className="flex items-center gap-6">
          <Link to="/privacy" className="transition hover:text-cluvo-primary">
            Privacy Policy
          </Link>
          <Link to="/terms" className="transition hover:text-cluvo-primary">
            Terms
          </Link>
          <a href="mailto:chigzo.app@gmail.com" className="transition hover:text-cluvo-primary">
            Contact
          </a>
        </div>
      </div>
    </div>
  )
}

function FeaturesSection() {
  return (
    <div className="border-t border-neutral-200 bg-white px-6 py-20 sm:py-24">
      <div className="mx-auto max-w-6xl">
        <div className="max-w-2xl">
          <span className="chigzo-eyebrow">Everything in sync</span>
          <h2 className="mt-4 font-display text-3xl font-bold tracking-[-0.045em] text-cluvo-primary sm:text-4xl">
            Everything you need to run a community
          </h2>
          <p className="mt-4 text-base leading-relaxed text-neutral-500">
            From events to payments, chigzo has you covered.
          </p>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {features.map((f) => (
            <div key={f.title} className="chigzo-card p-6 transition hover:border-neutral-300 hover:shadow-[var(--shadow-soft)]">
              <div className="chigzo-icon-tile">
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                  <path strokeLinecap="round" strokeLinejoin="round" d={f.svg} />
                </svg>
              </div>
              <h3 className="mt-5 font-display text-base font-bold text-neutral-800">{f.title}</h3>
              <p className="mt-2 text-[13px] leading-relaxed text-neutral-500">{f.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

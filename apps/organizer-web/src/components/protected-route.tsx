import { useEffect, useRef, useState, type ReactNode } from "react"
import { Navigate, useLocation } from "react-router-dom"
import { useAuth } from "../auth-context"
import { supabaseFetch } from "../supabase-fetch"
import { rememberPostLoginPath } from "../lib/post-login"
import OrganizerConsentGate from "./organizer-consent-gate"

export default function ProtectedRoute({ children }: { children: ReactNode }) {
  const { session, loading, blockSession } = useAuth()
  const location = useLocation()
  const [checking, setChecking] = useState(false)
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [verifiedUserId, setVerifiedUserId] = useState<string | null | undefined>(undefined)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [deletionGrace, setDeletionGrace] = useState(false)
  const [consentNeeded, setConsentNeeded] = useState(false)
  const [retryKey, setRetryKey] = useState(0)
  const allowedRef = useRef<boolean | null>(null)
  const verifiedUserIdRef = useRef<string | null | undefined>(undefined)

  const sessionUserId = session?.user?.id ?? null

  useEffect(() => {
    if (!session) {
      allowedRef.current = null
      verifiedUserIdRef.current = undefined
      setAllowed(null)
      setVerifiedUserId(undefined)
      setChecking(false)
      setVerifyError(null)
      setDeletionGrace(false)
      setConsentNeeded(false)
      return
    }

    const userId = session.user?.id ?? null
    // A token refresh for the same already-verified user must stay invisible:
    // re-check silently and keep the dashboard (and any open form) mounted.
    const silentRecheck = allowedRef.current === true && verifiedUserIdRef.current === userId
    let cancelled = false

    if (!silentRecheck) {
      allowedRef.current = null
      verifiedUserIdRef.current = undefined
      setAllowed(null)
      setVerifiedUserId(undefined)
      setChecking(true)
      setDeletionGrace(false)
      setConsentNeeded(false)
    }
    setVerifyError(null)

    const approve = () => {
      allowedRef.current = true
      verifiedUserIdRef.current = userId
      setVerifiedUserId(userId)
      setAllowed(true)
    }
    const deny = () => {
      allowedRef.current = false
      verifiedUserIdRef.current = undefined
      setVerifiedUserId(undefined)
      setAllowed(false)
    }

    ;(async () => {
      const { checkOrganizerSession, organizerConsentUpToDate } = await import("../supabase-fetch")
      const verdict = await checkOrganizerSession(session.access_token)
      if (cancelled) return
      // Only on opening the page: a token refresh must not close an open form.
      const agreed = !verdict.ok || !verdict.organizer || silentRecheck ||
        await organizerConsentUpToDate(session.access_token)
      if (cancelled) return
      setChecking(false)
      if (verdict.deletionGrace) {
        setDeletionGrace(true)
        deny()
      } else if (verdict.ok && !verdict.organizer) {
        await blockSession(verdict.message)
        deny()
      } else if (!verdict.ok && verdict.networkError) {
        // Gate unreachable — deny for now, but let the user retry rather than
        // signing them out over a transient blip.
        setVerifyError(verdict.error)
        deny()
      } else if (!verdict.ok) {
        // Reached the server, session rejected (invalid/expired).
        await blockSession(verdict.error ?? verdict.message)
        deny()
      } else if (!agreed) {
        setConsentNeeded(true)
        deny()
      } else {
        approve()
      }
    })()
    return () => {
      cancelled = true
    }
  }, [session?.access_token, session?.user?.id, blockSession, retryKey])

  const verifiedForCurrentUser = allowed === true && verifiedUserId === sessionUserId

  if (
    loading ||
    checking ||
    (session && (allowed === null || (allowed === true && !verifiedForCurrentUser)))
  ) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50">
        <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  if (verifyError) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50 p-6">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-sm p-6 text-center">
          <p className="text-sm text-neutral-600">{verifyError}</p>
          <div className="mt-5 flex flex-col gap-2">
            <button
              type="button"
              onClick={() => {
                setVerifyError(null)
                allowedRef.current = null
                verifiedUserIdRef.current = undefined
                setVerifiedUserId(undefined)
                setAllowed(null)
                setRetryKey((k) => k + 1)
              }}
              className="chigzo-btn chigzo-btn-primary w-full"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={async () => {
                await blockSession(verifyError)
                setVerifyError(null)
                setAllowed(false)
              }}
              className="chigzo-btn chigzo-btn-outline w-full"
            >
              Sign in again
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (deletionGrace) {
    return (
      <div className="flex h-dvh items-center justify-center bg-neutral-50 p-6">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-md p-6 text-center">
          <h1 className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">
            Your account is scheduled for deletion
          </h1>
          <p className="mt-2 text-sm text-neutral-600">
            Your chigzo account is in its 30-day deletion grace period, so the
            organizer portal is unavailable. You can restore your account from
            the chigzo mobile app (Profile → Keep my account), or sign in there
            to cancel the deletion.
          </p>
          <div className="mt-5 flex flex-col gap-2">
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await supabaseFetch(
                    "/functions/v1/cancel-account-deletion",
                    session?.access_token,
                    { source: "web" },
                  )
                  if (res.ok) {
                    setDeletionGrace(false)
                    allowedRef.current = null
                    verifiedUserIdRef.current = undefined
                    setVerifiedUserId(undefined)
                    setAllowed(null)
                    setRetryKey((k) => k + 1)
                  }
                } catch {
                  // Leave the grace screen; the mobile app remains the
                  // reliable restore path.
                }
              }}
              className="chigzo-btn chigzo-btn-primary w-full"
            >
              Keep my account
            </button>
            <button
              type="button"
              onClick={async () => {
                await blockSession("Your account is scheduled for deletion.")
                setDeletionGrace(false)
                setAllowed(false)
              }}
              className="chigzo-btn chigzo-btn-outline w-full"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (session && consentNeeded) {
    // Accepting reloads the page the organizer asked for.
    rememberPostLoginPath(location.pathname)
    return (
      <div className="flex min-h-dvh items-center justify-center bg-neutral-50 p-6">
        <div className="chigzo-card chigzo-card-shadow w-full max-w-2xl p-6 sm:p-8">
          <OrganizerConsentGate onBack={() => {}} />
        </div>
      </div>
    )
  }

  if (!session || allowed === false) {
    rememberPostLoginPath(location.pathname)
    return <Navigate to="/" replace />
  }
  return <>{children}</>
}

import { useState } from "react"
import { useAuth } from "../auth-context"

// Single authentication entry point for the organizer portal: Continue with
// Google. There is no email/password entry — accounts are created or matched
// by Google. The landing screen routes by role after sign-in (organizer to the
// dashboard, everyone else to community onboarding).
export default function EmailFirst() {
  const { signInWithGoogle, error: authError, clearMessages } = useAuth()

  const [localError, setLocalError] = useState("")
  const [googleBusy, setGoogleBusy] = useState(false)

  const shownError = localError || authError || ""

  const handleGoogle = async () => {
    setLocalError("")
    clearMessages()
    setGoogleBusy(true)
    try {
      await signInWithGoogle()
    } catch {
      setLocalError("Google sign-in failed. Try again.")
    } finally {
      // signInWithGoogle swallows its own errors (they surface via authError),
      // and it may resolve without navigating. Always release the button so it
      // can never get stuck on "Connecting...".
      setGoogleBusy(false)
    }
  }

  return (
    <div className="flex flex-col">
      <span className="chigzo-eyebrow">Welcome back</span>
      {shownError && (
        <div className="mb-4 mt-4 w-full rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600">
          {shownError}
        </div>
      )}

      <h2 className="mt-4 font-display text-[26px] font-bold leading-tight tracking-[-0.045em] text-cluvo-primary">Welcome to chigzo</h2>
      <p className="mt-2 text-[13px] leading-relaxed text-neutral-500">Continue with Google to sign in or create your account.</p>

      <button
        type="button"
        disabled={googleBusy}
        onClick={handleGoogle}
        className="chigzo-btn chigzo-btn-primary mt-7 flex w-full"
      >
        <svg className="h-5 w-5" viewBox="0 0 24 24">
          <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#fff" fillOpacity="0.9" />
          <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#fff" fillOpacity="0.9" />
          <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#fff" fillOpacity="0.9" />
          <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#fff" fillOpacity="0.9" />
        </svg>
        {googleBusy ? "Connecting..." : "Continue with Google"}
      </button>

      <p className="mt-5 text-center text-[11px] leading-relaxed text-neutral-500">
        By continuing, you agree to our community guidelines.
      </p>
    </div>
  )
}

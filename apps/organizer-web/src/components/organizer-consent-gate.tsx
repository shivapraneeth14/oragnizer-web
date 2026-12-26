import { CONSENT_VERSION } from "../legal/consent-version"
import { useState } from "react"
import { supabase } from "../supabase"
import { useAuth } from "../auth-context"
import { takePostLoginPath } from "../lib/post-login"
import TermsCheckbox from "./terms-checkbox"

interface Props {
  onBack: () => void
}

// Shown to EXISTING organizers (users who already own a community) when the
// server reports their recorded consent is missing or for an older policy
// version. Mirrors the acceptance step of NewUserFlow: tick the box (reading
// the full texts in dialogs), record consent server-side, then continue to
// the dashboard.
export default function OrganizerConsentGate({ onBack }: Props) {
  const { signOut } = useAuth()
  const [accepted, setAccepted] = useState(false)
  const [isAdult, setIsAdult] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState("")

  const handleAccept = async () => {
    if (!accepted) {
      setSubmitError("Please accept the Privacy Policy and Terms of Service to continue.")
      return
    }
    if (!isAdult) {
      setSubmitError("Please confirm you are 18 years or older to continue.")
      return
    }
    setSubmitting(true)
    setSubmitError("")
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const token = session?.access_token ?? null
      if (!token) {
        setSubmitError("Please sign in to continue.")
        return
      }
      const { supabaseFetch } = await import("../supabase-fetch")
      const res = await supabaseFetch("/functions/v1/record-consent", token, { source: "web", consent_version: CONSENT_VERSION })
      if (!res.ok) {
        setSubmitError("Could not record your agreement. Refresh the page and try again.")
        return
      }
      window.location.href = takePostLoginPath()
    } catch {
      setSubmitError("Connection error. Check your internet and try again.")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={() => { signOut(); onBack() }}
        className="mb-4 text-sm text-neutral-500 hover:underline"
      >
        &larr; Sign out
      </button>

      <h2 className="font-display text-[26px] font-bold leading-tight tracking-[-0.045em] text-cluvo-primary">Agree to our policies</h2>
      <p className="mt-2 text-[13px] leading-relaxed text-neutral-500">
        Please review and agree to our policies before continuing to your dashboard.
      </p>

      <div className="mt-6">
        <TermsCheckbox value={accepted} onChange={setAccepted} />
        <label className="mt-3 flex cursor-pointer items-start gap-3 text-sm text-neutral-700">
          <input
            type="checkbox"
            checked={isAdult}
            onChange={(e) => setIsAdult(e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-cluvo-primary"
          />
          <span>I confirm I am 18 years or older</span>
        </label>
      </div>

      {submitError && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600">{submitError}</div>
      )}

      <button
        type="button"
        onClick={handleAccept}
        disabled={submitting || !accepted || !isAdult}
        className="chigzo-btn chigzo-btn-primary mt-6 w-full"
      >
        {submitting ? "Saving..." : "I Agree & Continue"}
      </button>
    </div>
  )
}

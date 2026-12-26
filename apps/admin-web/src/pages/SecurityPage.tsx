import { useEffect, useState } from "react"
import { useAuth } from "../Auth"
import {
  enrollTotp,
  verifyCode,
  generateRecoveryCodes,
  setEnforcement,
  loadMfaState,
  type EnrollResult,
} from "../lib/mfa"

type Step = "idle" | "enrolling" | "codes"

export default function SecurityPage() {
  const { hasFactor, mfaEnforced, mfaRequired, refreshMfa } = useAuth()
  const [aal2, setAal2] = useState(false)
  const [step, setStep] = useState<Step>("idle")
  const [enroll, setEnroll] = useState<EnrollResult | null>(null)
  const [code, setCode] = useState("")
  const [codes, setCodes] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  useEffect(() => {
    loadMfaState().then((s) => setAal2(s.currentLevel === "aal2")).catch(() => {})
  }, [step, mfaRequired])

  const startEnroll = async () => {
    setError(""); setNotice(""); setBusy(true)
    try {
      const r = await enrollTotp()
      setEnroll(r)
      setStep("enrolling")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start enrollment.")
    } finally {
      setBusy(false)
    }
  }

  const confirmEnroll = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!enroll || code.trim().length < 6) return
    setError(""); setBusy(true)
    try {
      await verifyCode(enroll.factorId, code)
      // Session is now aal2 — generate recovery codes and show them once.
      const rc = await generateRecoveryCodes()
      setCodes(rc)
      setCode("")
      setEnroll(null)
      setStep("codes")
      await refreshMfa()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed.")
    } finally {
      setBusy(false)
    }
  }

  const regenerate = async () => {
    setError(""); setNotice(""); setBusy(true)
    try {
      const rc = await generateRecoveryCodes()
      setCodes(rc)
      setStep("codes")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate codes. Sign in with your authenticator first.")
    } finally {
      setBusy(false)
    }
  }

  const toggleEnforcement = async (enabled: boolean) => {
    setError(""); setNotice(""); setBusy(true)
    try {
      await setEnforcement(enabled)
      await refreshMfa()
      setNotice(enabled ? "Mandatory MFA is now ON for all admins." : "Mandatory MFA is now OFF.")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update enforcement.")
    } finally {
      setBusy(false)
    }
  }

  const copyCodes = () => {
    navigator.clipboard?.writeText(codes.join("\n")).then(
      () => setNotice("Recovery codes copied to clipboard."),
      () => setNotice(""),
    )
  }

  return (
    <div className="mx-auto max-w-2xl p-4 sm:p-6">
      <h1 className="text-2xl font-semibold text-neutral-900">Security</h1>
      <p className="mt-1 text-sm text-neutral-500">Two-factor authentication for your admin account.</p>

      {error && <div className="mt-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{error}</div>}
      {notice && <div className="mt-4 rounded-lg bg-green-50 px-4 py-3 text-sm text-green-700">{notice}</div>}

      {/* STATUS */}
      <div className="mt-6 rounded-2xl border border-neutral-200 bg-white p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-semibold text-neutral-900">Authenticator app</h2>
            <p className="mt-1 text-sm text-neutral-500">
              {hasFactor ? "An authenticator is set up for this account." : "No authenticator is set up yet."}
            </p>
          </div>
          <span className={`rounded-full px-3 py-1 text-xs font-medium ${hasFactor ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
            {hasFactor ? "Enabled" : "Not set up"}
          </span>
        </div>

        {step === "idle" && !hasFactor && (
          <button onClick={startEnroll} disabled={busy}
            className="mt-5 rounded-lg bg-cluvo-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-cluvo-primary-dark disabled:opacity-50">
            {busy ? "Starting..." : "Set up authenticator"}
          </button>
        )}

        {step === "idle" && hasFactor && (
          <div className="mt-5 flex flex-wrap gap-3">
            <button onClick={regenerate} disabled={busy}
              className="rounded-lg border border-neutral-300 px-4 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50">
              Regenerate recovery codes
            </button>
          </div>
        )}

        {/* ENROLL: QR + verify */}
        {step === "enrolling" && enroll && (
          <form onSubmit={confirmEnroll} className="mt-5">
            <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-neutral-600">
              <li>Open Google Authenticator (or any TOTP app).</li>
              <li>Scan the QR code below, or enter the setup key manually.</li>
              <li>Enter the 6-digit code it shows.</li>
            </ol>
            <div className="flex flex-col items-center gap-3 rounded-xl bg-neutral-50 p-4">
              <img src={enroll.qrCode} alt="Authenticator QR code" className="h-44 w-44" />
              <div className="text-center">
                <p className="text-xs text-neutral-500">Setup key (if you can't scan)</p>
                <code className="select-all break-all font-mono text-xs text-neutral-700">{enroll.secret}</code>
              </div>
            </div>
            <input
              autoFocus inputMode="numeric" autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="000000"
              className="mt-5 block w-full rounded-lg border border-neutral-300 px-3 py-2.5 text-center text-lg tracking-[0.4em] focus:border-cluvo-primary focus:outline-none focus:ring-1 focus:ring-cluvo-primary"
            />
            <div className="mt-4 flex gap-3">
              <button type="submit" disabled={busy || code.length < 6}
                className="rounded-lg bg-cluvo-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-cluvo-primary-dark disabled:opacity-50">
                {busy ? "Verifying..." : "Verify & enable"}
              </button>
              <button type="button" onClick={() => { setStep("idle"); setEnroll(null); setCode("") }}
                className="rounded-lg border border-neutral-300 px-4 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50">
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* RECOVERY CODES (shown once) */}
        {step === "codes" && (
          <div className="mt-5">
            <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800">
              Save these recovery codes now. Each works once and they will not be shown again.
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2 rounded-xl bg-neutral-900 p-4 font-mono text-sm text-neutral-100">
              {codes.map((c) => <div key={c} className="select-all">{c}</div>)}
            </div>
            <div className="mt-4 flex gap-3">
              <button onClick={copyCodes}
                className="rounded-lg border border-neutral-300 px-4 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50">
                Copy codes
              </button>
              <button onClick={() => { setCodes([]); setStep("idle") }}
                className="rounded-lg bg-cluvo-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-cluvo-primary-dark">
                I've saved them
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ENFORCEMENT */}
      <div className="mt-6 rounded-2xl border border-neutral-200 bg-white p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-semibold text-neutral-900">Mandatory MFA</h2>
            <p className="mt-1 text-sm text-neutral-500">
              When on, every admin must pass MFA to use the dashboard. Turning it on is only allowed once all
              admins have an authenticator and recovery codes, so no one can be locked out.
            </p>
          </div>
          <span className={`rounded-full px-3 py-1 text-xs font-medium ${mfaEnforced ? "bg-green-100 text-green-700" : "bg-neutral-100 text-neutral-600"}`}>
            {mfaEnforced ? "On" : "Off"}
          </span>
        </div>
        {!aal2 && (
          <p className="mt-4 text-xs text-amber-700">Sign in with your authenticator (MFA) to change this setting.</p>
        )}
        <div className="mt-5">
          {mfaEnforced ? (
            <button onClick={() => toggleEnforcement(false)} disabled={busy || !aal2}
              className="rounded-lg border border-neutral-300 px-4 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50">
              Turn off mandatory MFA
            </button>
          ) : (
            <button onClick={() => toggleEnforcement(true)} disabled={busy || !aal2 || !hasFactor}
              className="rounded-lg bg-cluvo-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-cluvo-primary-dark disabled:opacity-50">
              Enable mandatory MFA
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

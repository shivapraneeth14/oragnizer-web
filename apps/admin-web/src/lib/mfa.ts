import { supabase } from "../supabase"

// Thin wrappers around Supabase MFA + the admin-mfa-* edge functions.
// Nothing here logs secrets, TOTP codes or recovery codes.

export interface MfaState {
  hasVerifiedFactor: boolean
  currentLevel: string | null // "aal1" | "aal2"
  nextLevel: string | null
  enforced: boolean
}

export async function loadMfaState(): Promise<MfaState> {
  const [{ data: aal }, { data: factors }, enforcedRes] = await Promise.all([
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
    supabase.auth.mfa.listFactors(),
    supabase.rpc("is_mfa_enforced"),
  ])
  const verified = (factors?.totp ?? []).some((f) => f.status === "verified")
  return {
    hasVerifiedFactor: verified,
    currentLevel: aal?.currentLevel ?? null,
    nextLevel: aal?.nextLevel ?? null,
    enforced: enforcedRes.data === true,
  }
}

// A step-up is needed when the account has a verified factor but the live
// session is still at aal1.
export async function stepUpRequired(): Promise<boolean> {
  const s = await loadMfaState()
  return s.hasVerifiedFactor && s.currentLevel === "aal1" && s.nextLevel === "aal2"
}

export interface EnrollResult {
  factorId: string
  qrCode: string // SVG data-uri for the authenticator QR
  secret: string // manual-entry fallback; shown in UI only, never logged
}

export async function enrollTotp(): Promise<EnrollResult> {
  // Remove any half-finished (unverified) factors first so re-enrolling is clean.
  const { data: list } = await supabase.auth.mfa.listFactors()
  for (const f of list?.totp ?? []) {
    if (f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id })
  }
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp" })
  if (error || !data) throw new Error(error?.message ?? "Could not start MFA enrollment.")
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret }
}

// Verify a 6-digit code against a factor (used both to finish enrollment and to
// satisfy a login step-up). On success the session is upgraded to aal2.
export async function verifyCode(factorId: string, code: string): Promise<void> {
  const { data: challenge, error: cErr } = await supabase.auth.mfa.challenge({ factorId })
  if (cErr || !challenge) throw new Error(cErr?.message ?? "Could not start verification.")
  const { error: vErr } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code: code.trim(),
  })
  if (vErr) throw new Error(vErr.message || "Invalid code. Try again.")
}

// Verify using the account's first verified TOTP factor (login step-up).
export async function verifyLoginCode(code: string): Promise<void> {
  const { data: list } = await supabase.auth.mfa.listFactors()
  const factor = (list?.totp ?? []).find((f) => f.status === "verified")
  if (!factor) throw new Error("No authenticator is set up for this account.")
  await verifyCode(factor.id, code)
}

async function callEdge<T>(name: string, body?: unknown): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body: body ?? {} })
  if (error) {
    // supabase-js wraps non-2xx; surface the server message when present.
    let msg = error.message
    try {
      const ctx = (error as { context?: Response }).context
      if (ctx) msg = ((await ctx.json()) as { error?: string }).error ?? msg
    } catch { /* keep msg */ }
    throw new Error(msg)
  }
  return data as T
}

// Returns the recovery codes ONCE (shown in the UI, never logged). Requires aal2.
export async function generateRecoveryCodes(): Promise<string[]> {
  const { codes } = await callEdge<{ codes: string[] }>("admin-mfa-recovery-codes")
  return codes
}

// Consume a recovery code when the authenticator is lost; removes the factor so
// the admin can re-enroll.
export async function recoverWithCode(code: string): Promise<void> {
  await callEdge("admin-mfa-recover", { recovery_code: code.trim() })
}

// Turn mandatory MFA on/off (requires aal2; enabling is refused server-side unless
// every admin already has a verified factor + recovery codes).
export async function setEnforcement(enabled: boolean): Promise<boolean> {
  const { mfa_enforced } = await callEdge<{ mfa_enforced: boolean }>("admin-mfa-enforce", { enabled })
  return mfa_enforced
}

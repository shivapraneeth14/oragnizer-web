// Reads the Authenticator Assurance Level from a GoTrue access token.
// The token reached the function through the verified gateway; we only need the
// `aal` claim to tell an MFA-verified (aal2) session from a password-only (aal1) one.
export function tokenAal(token: string): string {
  try {
    const part = token.split(".")[1]
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"))
    const payload = JSON.parse(json) as { aal?: string }
    return payload.aal ?? "aal1"
  } catch {
    return "aal1"
  }
}

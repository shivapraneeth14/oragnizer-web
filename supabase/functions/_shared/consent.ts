// Current policy version users are asked to agree to.
// Bump this string when the Privacy Policy / Terms of Service content
// changes so existing consent rows keep their original version (immutable
// history) while new signups record the new version. Keep in sync with:
//   apps/mobile/lib/legal_content.dart (consentVersion)
//   apps/organizer-web/src/legal/consent-version.ts
export const CONSENT_VERSION = "2026-11-20"

export function isValidConsentSource(source: unknown): source is "mobile" | "web" {
  return source === "mobile" || source === "web"
}

// Version of the per-transaction cancellation/refund wording. Different from
// CONSENT_VERSION (the one-time sign-in agreement): this is re-confirmed on
// every payment and cancellation, and stored against that transaction.
export const TRANSACTION_POLICY_VERSION = "2026-11-20"

export type PolicyAckCheck =
  | { ok: true; source: "mobile" | "web" }
  | { ok: false; error: string }

// Strict server-side check used by payment, cancellation and deletion flows.
// The client must send the tick, the exact current version and a valid source.
// Source is recorded for audit only — it never changes the rule.
export function checkPolicyAcknowledgement(
  body: Record<string, unknown>,
  version: string,
  ackField: "policy_acknowledged" | "consent_accepted" = "policy_acknowledged",
): PolicyAckCheck {
  if (body[ackField] !== true) {
    return { ok: false, error: "You must confirm you understand the policy before continuing." }
  }
  if (body.policy_version !== version) {
    return { ok: false, error: "This policy has changed. Please review and confirm again." }
  }
  if (!isValidConsentSource(body.source)) {
    return { ok: false, error: "Invalid request source." }
  }
  return { ok: true, source: body.source }
}

// True when the user has AT LEAST ONE consent row (any version). Used by
// transactional edge functions (payments, registration) as a server-side
// backstop: you cannot spend money or book without a recorded consent.
// Re-prompting for a NEWER version is the clients' consent-gate job — this
// check never demands the latest version, so paying users are not bricked
// mid-purchase when a policy is updated.
export async function hasConsentRecord(
  client: { from: (table: string) => any },
  userId: string,
): Promise<boolean> {
  const { data } = await client
    .from("consent_log")
    .select("id")
    .eq("user_id", userId)
    .limit(1)
    .maybeSingle()
  return !!data
}

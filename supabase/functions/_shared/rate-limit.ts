import { optionalEnv, requiredEnv } from "./env.ts"
import { getCorsHeaders } from "./cors.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

// HMAC-pepper the rate-limit identifier before it is written to the
// rate_limits table. Raw client IPs and user UUIDs are personal data;
// hashing them with a server-side pepper means a database dump of
// rate_limits reveals nothing about who was rate-limited. The pepper
// is optional for local dev — without it the identifier is stored raw
// (matching previous behavior) so tests and `supabase start` keep working.
const RATE_LIMIT_PEPPER = optionalEnv("RATE_LIMIT_PEPPER")

async function pepperIdentifier(identifier: string): Promise<string> {
  const pepper = RATE_LIMIT_PEPPER || supabaseServiceKey
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(pepper),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(identifier))
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("")
}

export interface RateLimitConfig {
  maxRequests: number
  windowSeconds: number
  action: string
}

const DEFAULTS: Record<string, RateLimitConfig> = {
  register: { maxRequests: 5, windowSeconds: 300, action: "register" },
  "check-account": { maxRequests: 30, windowSeconds: 60, action: "check_account" },
  "check-account-email": { maxRequests: 10, windowSeconds: 300, action: "check_account_email" },
  "check-username": { maxRequests: 30, windowSeconds: 60, action: "check_username" },
  "check-community-name": { maxRequests: 30, windowSeconds: 60, action: "check_community_name" },
  login: { maxRequests: 10, windowSeconds: 300, action: "login" },
  "login-email": { maxRequests: 10, windowSeconds: 300, action: "login_email" },
  "complete-google-profile": { maxRequests: 10, windowSeconds: 300, action: "complete_google_profile" },
  "check-organizer": { maxRequests: 60, windowSeconds: 60, action: "check_organizer" },
  "create-payment": { maxRequests: 10, windowSeconds: 300, action: "create_payment" },
  "quote-payment": { maxRequests: 60, windowSeconds: 60, action: "quote_payment" },
  "coupon-management": { maxRequests: 60, windowSeconds: 60, action: "coupon_management" },
  "cleanup-booking": { maxRequests: 10, windowSeconds: 300, action: "cleanup_booking" },
  "cancel-registration": { maxRequests: 10, windowSeconds: 300, action: "cancel_registration" },
  "seed-admin": { maxRequests: 3, windowSeconds: 3600, action: "seed_admin" },
  "admin-delete-user": { maxRequests: 10, windowSeconds: 300, action: "admin_delete_user" },
  "admin-undelete-user": { maxRequests: 10, windowSeconds: 300, action: "admin_undelete_user" },
  "admin-list-profiles": { maxRequests: 60, windowSeconds: 60, action: "admin_list_profiles" },
  "organizer-contacts": { maxRequests: 60, windowSeconds: 60, action: "organizer_contacts" },
  "delete-account": { maxRequests: 5, windowSeconds: 300, action: "delete_account" },
  "verify-payment-webhook": { maxRequests: 600, windowSeconds: 60, action: "verify_payment_webhook" },
  "reconcile-payments": { maxRequests: 30, windowSeconds: 60, action: "reconcile_payments" },
  "create-community": { maxRequests: 3, windowSeconds: 600, action: "create_community" },
  "check-community-email": { maxRequests: 30, windowSeconds: 60, action: "check_community_email" },
  "create-beneficiary": { maxRequests: 5, windowSeconds: 600, action: "create_beneficiary" },
  "check-in": { maxRequests: 100, windowSeconds: 60, action: "check_in" },
  "forgot-password": { maxRequests: 10, windowSeconds: 300, action: "forgot_password" },
  "forgot-password-email": { maxRequests: 5, windowSeconds: 900, action: "forgot_password_email" },
  "verify-otp": { maxRequests: 10, windowSeconds: 300, action: "verify_otp" },
  "change-password": { maxRequests: 10, windowSeconds: 300, action: "change_password" },
  "cancel-event": { maxRequests: 5, windowSeconds: 300, action: "cancel_event" },
  "issue-refund": { maxRequests: 10, windowSeconds: 300, action: "issue_refund" },
  "request-refund-upi": { maxRequests: 20, windowSeconds: 300, action: "request_refund_upi" },
  "remove-beneficiary": { maxRequests: 10, windowSeconds: 600, action: "remove_beneficiary" },
  "switch-active-beneficiary": { maxRequests: 10, windowSeconds: 600, action: "switch_active_beneficiary" },
  "get-wallet-statement": { maxRequests: 30, windowSeconds: 60, action: "get_wallet_statement" },
  "delete-media": { maxRequests: 20, windowSeconds: 300, action: "delete_media" },
  "create-upload-signature": { maxRequests: 30, windowSeconds: 60, action: "create_upload_signature" },
  // Explicit defaults for every action used across edge functions. Unknown
  // actions are denied below (fail closed), never silently allowed.
  "access-grant": { maxRequests: 30, windowSeconds: 60, action: "access_grant" },
  "access-list": { maxRequests: 60, windowSeconds: 60, action: "access_list" },
  "access-lookup": { maxRequests: 60, windowSeconds: 60, action: "access_lookup" },
  "access-revoke": { maxRequests: 30, windowSeconds: 60, action: "access_revoke" },
  "access-update": { maxRequests: 30, windowSeconds: 60, action: "access_update" },
  "admin-adopt-refund": { maxRequests: 20, windowSeconds: 300, action: "admin_adopt_refund" },
  "admin-cancel-community-deletion": { maxRequests: 20, windowSeconds: 300, action: "admin_cancel_community_deletion" },
  "admin-delete-community": { maxRequests: 10, windowSeconds: 300, action: "admin_delete_community" },
  "admin-retry-refund": { maxRequests: 20, windowSeconds: 300, action: "admin_retry_refund" },
  "cancel-community-deletion": { maxRequests: 10, windowSeconds: 300, action: "cancel_community_deletion" },
  "check-in-data": { maxRequests: 120, windowSeconds: 60, action: "check_in_data" },
  "get-organizer-activity": { maxRequests: 60, windowSeconds: 60, action: "get_organizer_activity" },
  "organizer-access": { maxRequests: 30, windowSeconds: 60, action: "organizer_access" },
  "remove-member": { maxRequests: 30, windowSeconds: 60, action: "remove_member" },
  "verify-payment": { maxRequests: 30, windowSeconds: 60, action: "verify_payment" },
}

export async function checkRateLimit(
  identifier: string,
  functionName: string,
  config?: RateLimitConfig,
): Promise<{ allowed: boolean; remaining: number; retryAfter: number }> {
  const cfg = config ?? DEFAULTS[functionName]
  if (!cfg) {
    console.error(`[rate-limit] missing configuration for action: ${functionName}`)
    return { allowed: false, remaining: 0, retryAfter: 60 }
  }

  const { data } = await supabase.rpc("check_rate_limit", {
    p_identifier: await pepperIdentifier(identifier),
    p_action: cfg.action,
    p_max_requests: cfg.maxRequests,
    p_window_seconds: cfg.windowSeconds,
  }).single()

  const allowed = data === true
  return {
    allowed,
    remaining: allowed ? cfg.maxRequests - 1 : 0,
    retryAfter: cfg.windowSeconds,
  }
}

export function rateLimitResponse(retryAfter: number, req?: Request): Response {
  return new Response(JSON.stringify({ error: "Too many requests. Please wait before trying again." }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": retryAfter.toString(),
      ...getCorsHeaders(req),
    },
  })
}

export function getClientIp(req: Request): string {
  // Supabase Edge sits behind Cloudflare. On TEST we observed:
  //   cf-connecting-ip: <stable client IP>
  //   x-forwarded-for: <client>,<client>, <varying Cloudflare egress IP>
  // so the rightmost hop is NOT a stable client identity there. CF-Connecting-IP
  // is set by Cloudflare and cannot be spoofed by the caller; use it first.
  const cfIp = req.headers.get("cf-connecting-ip")?.trim()
  if (cfIp) return cfIp

  // Local edge runtime / non-Cloudflare proxies: x-real-ip is a single
  // platform-provided client IP. Never trust the leftmost x-forwarded-for
  // entry because a caller could rotate it to mint fresh buckets.
  const realIp = req.headers.get("x-real-ip")?.trim()
  if (realIp) return realIp

  const forwarded = req.headers.get("x-forwarded-for")
  if (forwarded) {
    const hops = forwarded.split(",").map((h) => h.trim()).filter(Boolean)
    if (hops.length > 0) return hops[hops.length - 1]
  }

  return "unknown"
}

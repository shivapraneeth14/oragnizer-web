// Shared helpers for signed Cloudinary uploads.
//
// The client never sends a raw folder or a preset: it sends a logical purpose
// (e.g. `avatars`) plus a resource type. The server maps the purpose to a
// folder under the per-project root (`chigzo/test` or `chigzo`) and signs the
// upload parameters with the account secret. This keeps the API secret on the
// backend and prevents a caller from writing anywhere else in the account.

export const UPLOAD_PURPOSES = {
  avatars: "avatars",
  "communities/logos": "communities/logos",
  "communities/banners": "communities/banners",
  "events/posters": "events/posters",
  "events/videos": "events/videos",
  "gallery/communities": "gallery/communities",
  "gallery/events": "gallery/events",
} as const

export type UploadPurpose = keyof typeof UPLOAD_PURPOSES

export const VALID_ROOT_FOLDERS = ["chigzo", "chigzo/test"] as const

export function resolveUploadFolder(root: string, purpose: string): string {
  const suffix = UPLOAD_PURPOSES[purpose as UploadPurpose]
  if (!suffix) throw new Error("Invalid upload purpose.")
  const normalizedRoot = root.replace(/\/+$/, "")
  if (!(VALID_ROOT_FOLDERS as readonly string[]).includes(normalizedRoot)) {
    throw new Error("Invalid Cloudinary root folder configuration.")
  }
  return `${normalizedRoot}/${suffix}`
}

/**
 * Cloudinary API signature: SHA-1 hex digest of the alphabetically sorted
 * `key=value` parameters with the API secret appended to the end (no
 * separator). This mirrors the SDK `api_sign_request` helper. It is NOT an
 * HMAC: the secret is part of the hashed message, not the HMAC key.
 */
export async function cloudinarySignature(
  params: Record<string, string>,
  apiSecret: string,
): Promise<string> {
  const toSign = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&") + apiSecret
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(toSign))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

/** Signature for Cloudinary upload requests. */
export const cloudinaryUploadSignature = cloudinarySignature

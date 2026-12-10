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

/** HMAC-SHA1 hex signature over alphabetically sorted key=value parameters. */
export async function cloudinaryUploadSignature(
  params: Record<string, string>,
  apiSecret: string,
): Promise<string> {
  const toSign = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&")
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(toSign))
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

import { env } from "../config"
import { supabase } from "../supabase"

const MAX_FILE_SIZE = 10 * 1024 * 1024 // 10 MB
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"]
const ALLOWED_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp", ".gif"]

const MAX_VIDEO_SIZE = 100 * 1024 * 1024 // 100 MB
const ALLOWED_VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime", "video/x-m4v", "video/ogg"]
const ALLOWED_VIDEO_EXTENSIONS = [".mp4", ".webm", ".mov", ".m4v", ".ogg"]

/** Folder paths that already exist in the Cloudinary Media Library. */
export const CLOUDINARY_FOLDERS = {
  AVATARS: "chigzo/avatars",
  COMMUNITY_LOGOS: "chigzo/communities/logos",
  COMMUNITY_BANNERS: "chigzo/communities/banners",
  EVENT_POSTERS: "chigzo/events/posters",
  EVENT_VIDEOS: "chigzo/events/videos",
  GALLERY_COMMUNITIES: "chigzo/gallery/communities",
  GALLERY_EVENTS: "chigzo/gallery/events",
} as const

const SAFE_FOLDER = /^[A-Za-z0-9_\-/]+$/

function folderParams(folder?: string): Record<string, string> {
  if (!folder) return {}
  if (!SAFE_FOLDER.test(folder)) throw new Error("Invalid upload folder.")
  return { folder }
}

export async function validateImageFile(file: File): Promise<void> {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase()
  if ([".heic", ".heix"].includes(ext) || ["image/heic", "image/heif"].includes(file.type.toLowerCase())) {
    throw new Error("iPhone HEIC photos aren't supported. Please share a JPEG or PNG instead.")
  }
  // Some mobile browsers report an empty MIME type for an otherwise valid file.
  const mimeOk = file.type === "" || ALLOWED_TYPES.includes(file.type)
  if (!ALLOWED_EXTENSIONS.includes(ext) || !mimeOk) {
    throw new Error("Only JPEG, PNG, WebP, and GIF images are allowed.")
  }
  if (file.size > MAX_FILE_SIZE) {
    throw new Error("File is too large. Maximum size is 10 MB.")
  }

  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  if (header.length < 12) {
    throw new Error("Invalid image file format.")
  }

  const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
  const isPng =
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  const isWebp =
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x45 &&
    header[10] === 0x42 &&
    header[11] === 0x50
  const isGif =
    header[0] === 0x47 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x38

  if (!isJpeg && !isPng && !isWebp && !isGif) {
    throw new Error("Invalid image file header. Corrupted or unsupported image.")
  }
}

export async function validateVideoFile(file: File): Promise<void> {
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase()
  const mimeOk = file.type === "" || ALLOWED_VIDEO_TYPES.includes(file.type)
  if (!ALLOWED_VIDEO_EXTENSIONS.includes(ext) || !mimeOk) {
    throw new Error("Only MP4, WebM, MOV, M4V, and OGG videos are allowed.")
  }
  if (file.size > MAX_VIDEO_SIZE) {
    throw new Error("Video is too large. Maximum size is 100 MB.")
  }

  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  if (header.length < 8) {
    throw new Error("Invalid video file format.")
  }

  // MP4 / MOV: 'ftyp' at offset 4..7
  const isFtyp =
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70
  // WebM: 1A 45 DF A3
  const isWebm =
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  // OggS: 4F 67 67 53
  const isOgg =
    header[0] === 0x4f &&
    header[1] === 0x67 &&
    header[2] === 0x67 &&
    header[3] === 0x53
  // QuickTime moov: 6D 6F 6F 76
  const isMoov =
    header[4] === 0x6d &&
    header[5] === 0x6f &&
    header[6] === 0x6f &&
    header[7] === 0x76

  if (!isFtyp && !isWebm && !isOgg && !isMoov) {
    throw new Error("Invalid video file header. Corrupted or unsupported video.")
  }
}

// NOTE: Cloudinary rejects the `eager` upload parameter on unsigned uploads
// ("Eager parameter is not allowed when using unsigned upload"), so the
// 1080p derivative must be configured on the upload preset itself (dashboard:
// preset → incoming transformation `w_1080,q_auto`). Until then, every stored
// URL is rewritten to the on-the-fly `w_1080,q_auto` derivative at delivery
// (see cloudinaryPlayableVideoUrl), which the mobile app also applies.
const MAX_VIDEO_LONG_EDGE = 3840 // reject 8K+ originals

interface UploadResult {
  secureUrl: string
  eagerUrl?: string
}

/**
 * Thrown/cancelled uploads reject with this sentinel so callers can tell an
 * intentional cancel (from an AbortSignal) apart from a real failure.
 */
export const UPLOAD_CANCELLED = "UPLOAD_CANCELLED"

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.message === UPLOAD_CANCELLED
}

/** Pull the most useful message out of a Cloudinary error response body. */
function parseCloudinaryError(body: string): string {
  try {
    const d = JSON.parse(body) as { error?: { message?: string } | string }
    if (typeof d?.error === "string") return d.error
    if (d?.error?.message) return d.error.message
  } catch {
    // non-JSON body — fall through
  }
  return "Upload failed"
}

interface UploadSignature {
  cloudName: string
  apiKey: string
  uploadPreset: string
  folder: string
  resourceType: "image" | "video"
  timestamp: string
  signature: string
}

/**
 * Ask the authenticated Supabase function for a signed upload. The server
 * chooses the folder root (TEST: chigzo/test, PROD: chigzo) and holds the
 * Cloudinary API secret, so the client never sees it.
 */
interface UploadTarget {
  communityId?: string
  eventId?: string
}

async function fetchUploadSignature(
  purpose: string,
  resourceType: "image" | "video",
  signal?: AbortSignal,
  target: UploadTarget = {},
): Promise<UploadSignature> {
  const { data, error } = await supabase.auth.getSession()
  if (error || !data.session) {
    throw new Error("Please sign in again before uploading.")
  }
  const response = await fetch(
    `${env.supabaseUrl}/functions/v1/create-upload-signature`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.session.access_token}`,
        apikey: env.supabaseAnonKey,
      },
      body: JSON.stringify({
        purpose,
        resourceType,
        ...(target.communityId ? { community_id: target.communityId } : {}),
        ...(target.eventId ? { event_id: target.eventId } : {}),
      }),
      signal,
    },
  )
  if (!response.ok) {
    throw new Error(parseCloudinaryError(await response.text()))
  }
  return (await response.json()) as UploadSignature
}

async function uploadFile(
  file: File,
  resourceType: "image" | "video",
  timeoutMs: number,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  extraParams: Record<string, string> = {},
  target: UploadTarget = {},
): Promise<UploadResult> {
  if (signal?.aborted) throw new Error(UPLOAD_CANCELLED)

  const requestedFolder = folderParams(extraParams.folder).folder
  if (!requestedFolder) throw new Error("Upload folder is required.")
  // Production constants are `chigzo/<purpose>`; the server applies the
  // environment root so the client cannot choose where the asset lands.
  const purpose = requestedFolder.replace(/^chigzo\//, "")
  const signed = await fetchUploadSignature(purpose, resourceType, signal, target)

  const formData = new FormData()
  formData.append("file", file)
  formData.append("api_key", signed.apiKey)
  formData.append("timestamp", signed.timestamp)
  formData.append("signature", signed.signature)
  formData.append("folder", signed.folder)
  formData.append("upload_preset", signed.uploadPreset)

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(
      "POST",
      `https://api.cloudinary.com/v1_1/${signed.cloudName}/${signed.resourceType}/upload`,
    )
    xhr.timeout = timeoutMs
    const onAbort = () => {
      xhr.abort()
      reject(new Error(UPLOAD_CANCELLED))
    }
    signal?.addEventListener("abort", onAbort)
    const cleanup = () => signal?.removeEventListener("abort", onAbort)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100))
      }
    }
    xhr.onload = () => {
      cleanup()
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(parseCloudinaryError(xhr.responseText)))
        return
      }
      try {
        const d = JSON.parse(xhr.responseText) as {
          secure_url?: string
          eager?: Array<{ secure_url?: string }>
        }
        if (!d.secure_url) {
          reject(new Error("Upload failed"))
          return
        }
        resolve({
          secureUrl: d.secure_url,
          eagerUrl: d.eager?.[0]?.secure_url,
        })
      } catch {
        reject(new Error("Upload failed"))
      }
    }
    xhr.onerror = () => {
      cleanup()
      reject(new Error("Upload failed. Check your connection and try again."))
    }
    xhr.ontimeout = () => {
      cleanup()
      reject(new Error("Upload timed out"))
    }
    xhr.onabort = () => {
      cleanup()
      reject(new Error(UPLOAD_CANCELLED))
    }
    xhr.send(formData)
  })
}

export interface UploadOptions {
  onProgress?: (percent: number) => void
  /** Fired after the bytes are sent, while Cloudinary processes/transcodes. */
  onProcessing?: () => void
  signal?: AbortSignal
  /** Destination path in the Cloudinary Media Library (e.g. `chigzo/avatars`). */
  folder?: string
  /** Target community/event for organizer media permission checks. */
  communityId?: string
  eventId?: string
}

export async function uploadToCloudinary(file: File, options: UploadOptions = {}): Promise<string> {
  const { onProgress, onProcessing, signal, folder, communityId, eventId } = options
  await validateImageFile(file)
  const result = await uploadFile(file, "image", 30_000, onProgress, signal, folderParams(folder), { communityId, eventId })
  onProcessing?.()
  return result.secureUrl
}

const VIDEO_METADATA_TIMEOUT_MS = 8_000

// Some mobile browsers never fire `loadedmetadata` for certain containers.
// Bound the read: if metadata is unavailable, proceed with the upload instead
// of leaving the UI spinning forever. Size/type checks have already passed.
function videoDimensions(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file)
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (dims: { width: number; height: number } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      URL.revokeObjectURL(objectUrl)
      resolve(dims)
    }
    timer = setTimeout(() => finish(null), VIDEO_METADATA_TIMEOUT_MS)
    const video = document.createElement("video")
    video.preload = "metadata"
    video.muted = true
    video.onloadedmetadata = () => finish({ width: video.videoWidth, height: video.videoHeight })
    video.onerror = () => finish(null)
    video.src = objectUrl
  })
}

// Same rewrite as the mobile app: point a raw Cloudinary video URL at its
// 1080p derivative (used as the fallback when the eager URL is unavailable).
export function cloudinaryPlayableVideoUrl(url: string): string {
  const marker = "/video/upload/"
  const idx = url.indexOf(marker)
  if (idx < 0) return url
  const rest = url.slice(idx + marker.length)
  if (!/^v\d+\//.test(rest)) return url // transformation already present
  const noExt = rest.replace(/\.[A-Za-z0-9]{2,5}(\?.*)?$/, "")
  return url.slice(0, idx + marker.length) + "w_1080,q_auto/" + noExt + ".mp4"
}

export async function uploadVideoToCloudinary(file: File, options: UploadOptions = {}): Promise<string> {
  const { onProgress, onProcessing, signal, folder, communityId, eventId } = options
  await validateVideoFile(file)
  const dims = await videoDimensions(file)
  if (dims && Math.max(dims.width, dims.height) > MAX_VIDEO_LONG_EDGE) {
    throw new Error("Videos above 4K resolution are not supported.")
  }
  const result = await uploadFile(file, "video", 120_000, onProgress, signal, folderParams(folder), { communityId, eventId })
  onProcessing?.()
  return result.eagerUrl ?? cloudinaryPlayableVideoUrl(result.secureUrl)
}

export interface CloudinaryImageOptions {
  width?: number
  height?: number
  /** `fill` crops to the exact box; `limit` (default) preserves the frame. */
  crop?: "limit" | "fill"
}

/**
 * Adds delivery transformations (modern format + auto quality + a capped size)
 * to an uploaded Cloudinary image. Non-Cloudinary URLs are returned unchanged.
 * Video poster URLs (`/video/upload/....jpg`) are treated as images.
 */
export function cloudinaryImageUrl(url: string, options: CloudinaryImageOptions = {}): string {
  if (!url) return url

  const imageMarker = "/image/upload/"
  const videoMarker = "/video/upload/"
  let marker = ""
  if (url.includes(imageMarker)) {
    marker = imageMarker
  } else if (url.includes(videoMarker) && /\.(jpe?g|png|webp)(\?.*)?$/i.test(url)) {
    marker = videoMarker
  } else {
    return url
  }

  const idx = url.indexOf(marker)
  const rest = url.slice(idx + marker.length)
  // Already transformed (avoids stacking on re-render).
  if (/\b(?:f_auto|q_auto)\b/.test(rest.split("/")[0])) return url

  const parts = ["f_auto", "q_auto"]
  if (options.width) parts.push(`w_${Math.round(options.width)}`)
  if (options.height) parts.push(`h_${Math.round(options.height)}`)
  if (options.height && options.crop === "fill") {
    parts.push("c_fill", "g_auto")
  } else {
    parts.push("c_limit")
  }

  return url.slice(0, idx + marker.length) + parts.join(",") + "/" + rest
}

export function videoPosterUrl(videoUrl: string): string {
  return videoUrl.replace(/\.(mp4|webm|mov|m4v|ogg)(\?.*)?$/i, ".jpg$2")
}

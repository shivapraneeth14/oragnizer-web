import { json, serveUser, service } from "../_shared/http.ts"
import { cloudinaryPublicId } from "../_shared/deletion.ts"
import { requiredEnv } from "../_shared/env.ts"

// Cleans up a file that was uploaded but never saved. Replaced and removed files
// are queued by the database itself. Nothing is deleted here: the worker does it
// a day later, and only if nothing uses the file by then, so this can never
// remove a file that somebody else is using or is about to save.
const DELAY_MS = 24 * 60 * 60 * 1000

serveUser("delete-media", {}, async ({ req, body }) => {
  const url = typeof body.asset_url === "string" ? body.asset_url.trim() : ""
  const publicId = cloudinaryPublicId(url || null)
  const cloud = requiredEnv("CLOUDINARY_CLOUD_NAME")
  const root = requiredEnv("CLOUDINARY_ROOT_FOLDER")
  if (!publicId || !/^[\w\-/]+$/.test(publicId) || !publicId.startsWith(`${root}/`) || !url.startsWith(`https://res.cloudinary.com/${cloud}/`)) {
    return json(req, 400, { error: "Valid asset_url is required" })
  }
  const { data: inUse, error } = await service.rpc("media_in_use", { p_public_id: publicId })
  if (error) throw error
  if (inUse) return json(req, 409, { error: "This file is in use." })
  const { error: queueError } = await service.from("media_cleanup_jobs").insert({
    public_id: publicId,
    resource_type: url.includes("/video/upload/") ? "video" : "image",
    next_attempt_at: new Date(Date.now() + DELAY_MS).toISOString(),
  })
  if (queueError) throw queueError
  return json(req, 202, { success: true, queued: true })
})

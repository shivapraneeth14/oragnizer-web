import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { requiredEnv } from "../_shared/env.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import {
  cloudinaryUploadSignature,
  resolveUploadFolder,
} from "../_shared/cloudinary-sign.ts"
import { userHasCommunityPermission, userHasEventPermission } from "../_shared/authz.ts"

// Signed Cloudinary uploads: the browser/mobile client asks this authenticated
// function for a short-lived signature, then uploads directly to Cloudinary.
// The API secret never leaves the backend. The root folder and preset are
// per-project secrets, so TEST and PROD are separated by the project that
// issued the signature.

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))
const cloudName = requiredEnv("CLOUDINARY_CLOUD_NAME")
const apiKey = requiredEnv("CLOUDINARY_API_KEY")
const apiSecret = requiredEnv("CLOUDINARY_API_SECRET")
const rootFolder = requiredEnv("CLOUDINARY_ROOT_FOLDER")
const uploadPreset = requiredEnv("CLOUDINARY_UPLOAD_PRESET")

function json(body: unknown, status: number, corsHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, corsHeaders)
  }

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) {
      return json({ error: "Unauthorized" }, 401, corsHeaders)
    }
    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) {
      return json({ error: "Invalid session" }, 401, corsHeaders)
    }

    const rl = await checkRateLimit(user.id, "create-upload-signature")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null) as {
      purpose?: unknown
      resourceType?: unknown
      community_id?: unknown
      event_id?: unknown
    } | null
    const purpose = typeof body?.purpose === "string" ? body.purpose.trim() : ""
    const resourceType = body?.resourceType === "video" ? "video" : "image"
    if ((body?.resourceType !== undefined && resourceType !== body.resourceType) || !purpose) {
      return json({ error: "Valid purpose and resourceType are required" }, 400, corsHeaders)
    }

    // Organizer media purposes require the matching permission. Avatars are
    // personal uploads for any signed-in customer and stay open to all.
    if (purpose !== "avatars") {
      const communityId = typeof body?.community_id === "string" ? body.community_id : ""
      const eventId = typeof body?.event_id === "string" ? body.event_id : ""
      let allowed = false
      if (purpose === "communities/logos" || purpose === "communities/banners") {
        if (communityId) {
          allowed = await userHasCommunityPermission(supabase, user.id, communityId, "community.edit")
            || await userHasCommunityPermission(supabase, user.id, communityId, "media.manage")
        }
      } else if (purpose === "events/posters" || purpose === "events/videos") {
        if (eventId) {
          allowed = await userHasEventPermission(supabase, user.id, eventId, "events.edit")
            || await userHasEventPermission(supabase, user.id, eventId, "events.create")
        } else if (communityId) {
          allowed = await userHasCommunityPermission(supabase, user.id, communityId, "events.create")
            || await userHasCommunityPermission(supabase, user.id, communityId, "events.edit")
        }
      } else if (purpose === "gallery/communities" || purpose === "gallery/events") {
        if (eventId) {
          allowed = await userHasEventPermission(supabase, user.id, eventId, "media.manage")
        } else if (communityId) {
          allowed = await userHasCommunityPermission(supabase, user.id, communityId, "media.manage")
        }
      }
      if (!allowed) {
        return json({ error: "You do not have permission to upload this media." }, 403, corsHeaders)
      }
    }

    let folder: string
    try {
      folder = resolveUploadFolder(rootFolder, purpose)
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "Invalid upload purpose" },
        400,
        corsHeaders,
      )
    }

    const timestamp = Math.floor(Date.now() / 1000).toString()
    const signature = await cloudinaryUploadSignature(
      { folder, timestamp, upload_preset: uploadPreset },
      apiSecret,
    )

    return json(
      {
        cloudName,
        apiKey,
        uploadPreset,
        folder,
        resourceType,
        timestamp,
        signature,
      },
      200,
      corsHeaders,
    )
  } catch (err) {
    return json(
      { error: err instanceof Error ? err.message : "Could not create upload signature" },
      500,
      corsHeaders,
    )
  }
})

import { optionalEnv, requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { cloudinaryPublicId } from "../_shared/deletion.ts"
import { cloudinarySignature } from "../_shared/cloudinary-sign.ts"
import { logError } from "../_shared/logger.ts"
import { getCorsHeaders } from "../_shared/cors.ts"
import { userHasCommunityPermission, userHasEventPermission } from "../_shared/authz.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

type CloudinaryDestroyResult =
  | { status: "ok" }
  | { status: "not_found" }
  | { status: "not_configured" }
  | { status: "error"; httpStatus?: number; detail?: string }

export async function cloudinaryDestroy(
  publicId: string,
  resourceType: "image" | "video" = "image",
): Promise<CloudinaryDestroyResult> {
  const apiKey = optionalEnv("CLOUDINARY_API_KEY")
  const apiSecret = optionalEnv("CLOUDINARY_API_SECRET")
  const cloud = optionalEnv("CLOUDINARY_CLOUD_NAME")
  if (!apiKey || !apiSecret || !cloud) {
    // Fail closed: never report a destroyed asset when provider credentials
    // are missing or misconfigured.
    return { status: "not_configured" }
  }

  const ts = Math.floor(Date.now() / 1000).toString()
  const signature = await cloudinarySignature(
    { public_id: publicId, timestamp: ts },
    apiSecret,
  )

  let res: Response
  try {
    res = await fetch(
      `https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/destroy`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          public_id: publicId,
          timestamp: ts,
          api_key: apiKey,
          signature,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    )
  } catch (err) {
    return {
      status: "error",
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  let body: Record<string, unknown> | null = null
  try {
    const parsed = await res.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    // Non-JSON response is a provider failure below.
  }

  const providerResult = typeof body?.result === "string" ? body.result : null
  if (providerResult === "ok") return { status: "ok" }
  if (providerResult === "not found") return { status: "not_found" }

  const providerError = (body?.error as Record<string, unknown> | undefined)?.message
  return {
    status: "error",
    httpStatus: res.status,
    detail: typeof providerError === "string" ? providerError : `HTTP ${res.status}`,
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function matchesPublicId(value: unknown, targetPublicId: string): boolean {
  if (typeof value !== "string" || !value) return false
  return cloudinaryPublicId(value) === targetPublicId
}

async function eventBelongsToCommunity(eventId: string, communityId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("events")
    .select("community_id")
    .eq("id", eventId)
    .maybeSingle()
  if (error) throw error
  return data?.community_id === communityId
}

// Non-admin callers must prove the target asset is bound to a record in a
// scope they are authorized to manage. A caller-supplied community_id/event_id
// alone is never sufficient, and there is no unscoped owner fallback.
async function hasAuthorizedAssetBinding(
  userId: string,
  targetPublicId: string,
  requestedCommunityId: string,
  requestedEventId: string,
): Promise<boolean> {
  const pattern = `%${targetPublicId}%`

  // Own profile avatar
  if (!requestedCommunityId && !requestedEventId) {
    const { data: profile, error } = await supabase
      .from("profiles")
      .select("avatar_url")
      .eq("id", userId)
      .maybeSingle()
    if (error) throw error
    if (matchesPublicId(profile?.avatar_url, targetPublicId)) return true
  }

  // Gallery media rows: derive the real parent scope from the DB row.
  const { data: mediaRows, error: mediaErr } = await supabase
    .from("media")
    .select("mediable_type,mediable_id,url,thumbnail_url")
    .or(`url.ilike.${pattern},thumbnail_url.ilike.${pattern}`)
    .limit(200)
  if (mediaErr) throw mediaErr
  for (const row of mediaRows ?? []) {
    if (
      !matchesPublicId(row.url, targetPublicId) &&
      !matchesPublicId(row.thumbnail_url, targetPublicId)
    ) {
      continue
    }
    if (row.mediable_type === "community") {
      if (requestedEventId) continue
      if (requestedCommunityId && requestedCommunityId !== row.mediable_id) continue
      if (
        await userHasCommunityPermission(supabase, userId, row.mediable_id, "media.manage") ||
        await userHasCommunityPermission(supabase, userId, row.mediable_id, "community.edit")
      ) {
        return true
      }
    } else if (row.mediable_type === "event") {
      if (requestedEventId && requestedEventId !== row.mediable_id) continue
      if (
        requestedCommunityId &&
        !(await eventBelongsToCommunity(row.mediable_id, requestedCommunityId))
      ) {
        continue
      }
      if (
        await userHasEventPermission(supabase, userId, row.mediable_id, "media.manage") ||
        await userHasEventPermission(supabase, userId, row.mediable_id, "events.edit")
      ) {
        return true
      }
    }
  }

  // Community banner / avatar fields.
  const { data: communityRows, error: communityErr } = await supabase
    .from("communities")
    .select("id,banner_url,community_avatar_url")
    .or(`banner_url.ilike.${pattern},community_avatar_url.ilike.${pattern}`)
    .limit(200)
  if (communityErr) throw communityErr
  for (const row of communityRows ?? []) {
    if (
      !matchesPublicId(row.banner_url, targetPublicId) &&
      !matchesPublicId(row.community_avatar_url, targetPublicId)
    ) {
      continue
    }
    if (requestedEventId) continue
    if (requestedCommunityId && requestedCommunityId !== row.id) continue
    if (
      await userHasCommunityPermission(supabase, userId, row.id, "community.edit") ||
      await userHasCommunityPermission(supabase, userId, row.id, "media.manage")
    ) {
      return true
    }
  }

  // Event poster / promo video fields.
  const { data: eventRows, error: eventErr } = await supabase
    .from("events")
    .select("id,community_id,image_url,video_url")
    .or(`image_url.ilike.${pattern},video_url.ilike.${pattern}`)
    .limit(200)
  if (eventErr) throw eventErr
  for (const row of eventRows ?? []) {
    if (
      !matchesPublicId(row.image_url, targetPublicId) &&
      !matchesPublicId(row.video_url, targetPublicId)
    ) {
      continue
    }
    if (requestedEventId && requestedEventId !== row.id) continue
    if (requestedCommunityId && requestedCommunityId !== row.community_id) continue
    if (
      await userHasEventPermission(supabase, userId, row.id, "events.edit") ||
      await userHasEventPermission(supabase, userId, row.id, "media.manage") ||
      await userHasCommunityPermission(supabase, userId, row.community_id, "media.manage") ||
      await userHasCommunityPermission(supabase, userId, row.community_id, "community.edit")
    ) {
      return true
    }
  }

  return false
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json", ...corsHeaders } })

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader || !authHeader.startsWith("Bearer ")) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return new Response(JSON.stringify({ error: "Invalid session" }), { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } })

    const rl = await checkRateLimit(user.id, "delete-media")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json()
    const { asset_url, public_id } = body
    const targetUrl = typeof asset_url === "string" ? asset_url.trim() : null
    const rawPublicId = typeof public_id === "string" ? public_id.trim() : null
    const requestedResourceType = body.resource_type === "video" ? "video" : "image"

    const derivedPublicId = targetUrl ? cloudinaryPublicId(targetUrl) : null
    if (rawPublicId && derivedPublicId && rawPublicId !== derivedPublicId) {
      return new Response(
        JSON.stringify({ error: "asset_url and public_id do not refer to the same asset" }),
        { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } },
      )
    }
    const targetPublicId = rawPublicId || derivedPublicId
    if (!targetPublicId || !/^[a-zA-Z0-9_\-\/]+$/.test(targetPublicId)) {
      return new Response(JSON.stringify({ error: "Valid asset_url or public_id is required" }), { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } })
    }

    const requestedCommunityId = asTrimmedString(body.community_id)
    const requestedEventId = asTrimmedString(body.event_id)
    if (
      (requestedCommunityId && !UUID_RE.test(requestedCommunityId)) ||
      (requestedEventId && !UUID_RE.test(requestedEventId))
    ) {
      return new Response(
        JSON.stringify({ error: "Valid community_id or event_id is required" }),
        { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } },
      )
    }

    const { data: callerProfile, error: profileError } = await supabase
      .from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle()
    if (profileError) throw profileError
    const isAdmin = callerProfile?.is_admin === true

    if (!isAdmin) {
      const authorized = await hasAuthorizedAssetBinding(
        user.id,
        targetPublicId,
        requestedCommunityId,
        requestedEventId,
      )
      if (!authorized) {
        return new Response(JSON.stringify({ error: "You do not have permission to delete this media." }), {
          status: 403, headers: { "Content-Type": "application/json", ...corsHeaders },
        })
      }
    }

    // 1. Anti-Destruction Guard (exact public-id matching):
    // Strictly forbid deleting any active profile avatar across the platform
    const pattern = `%${targetPublicId}%`
    const { data: profileRows, error: activeProfileError } = await supabase
      .from("profiles")
      .select("id,avatar_url")
      .ilike("avatar_url", pattern)
      .limit(200)
    if (activeProfileError) throw activeProfileError
    const activeProfile = (profileRows ?? []).find((row) =>
      matchesPublicId(row.avatar_url, targetPublicId)
    )
    if (activeProfile) {
      return new Response(
        JSON.stringify({ error: "Cannot destroy active profile avatar" }),
        { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }

    // Strictly forbid deleting active community banners or avatars
    const { data: communityRows, error: activeCommunityError } = await supabase
      .from("communities")
      .select("id,banner_url,community_avatar_url")
      .or(`banner_url.ilike.${pattern},community_avatar_url.ilike.${pattern}`)
      .limit(200)
    if (activeCommunityError) throw activeCommunityError
    const activeComm = (communityRows ?? []).find((row) =>
      matchesPublicId(row.banner_url, targetPublicId) ||
      matchesPublicId(row.community_avatar_url, targetPublicId)
    )
    if (activeComm) {
      return new Response(
        JSON.stringify({ error: "Cannot destroy active community asset" }),
        { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }

    // Strictly forbid deleting active event poster images or promotional videos
    const { data: eventRows, error: activeEventError } = await supabase
      .from("events")
      .select("id,image_url,video_url")
      .or(`image_url.ilike.${pattern},video_url.ilike.${pattern}`)
      .limit(200)
    if (activeEventError) throw activeEventError
    const activeEvent = (eventRows ?? []).find((row) =>
      matchesPublicId(row.image_url, targetPublicId) ||
      matchesPublicId(row.video_url, targetPublicId)
    )
    if (activeEvent) {
      return new Response(
        JSON.stringify({ error: "Cannot destroy active event asset" }),
        { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }

    // Strictly forbid deleting active gallery media (images, videos, thumbnails)
    const { data: mediaRows, error: activeMediaError } = await supabase
      .from("media")
      .select("id,url,thumbnail_url")
      .or(`url.ilike.${pattern},thumbnail_url.ilike.${pattern}`)
      .limit(200)
    if (activeMediaError) throw activeMediaError
    const activeMedia = (mediaRows ?? []).find((row) =>
      matchesPublicId(row.url, targetPublicId) ||
      matchesPublicId(row.thumbnail_url, targetPublicId)
    )
    if (activeMedia) {
      return new Response(
        JSON.stringify({ error: "Cannot destroy active gallery media asset" }),
        { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }

    // 2. Perform signed Cloudinary destruction. Video assets need the
    // video/destroy endpoint; folder paths are fine in either case.
    const resourceType = requestedResourceType === "video" || targetUrl?.includes("/video/upload/")
      ? "video"
      : "image"
    const destroyed = await cloudinaryDestroy(targetPublicId, resourceType)
    if (destroyed.status === "not_configured") {
      logError("delete-media: Cloudinary is not configured", { targetPublicId, userId: user.id })
      return new Response(
        JSON.stringify({ error: "Media deletion is not configured" }),
        { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }
    if (destroyed.status === "not_found") {
      return new Response(
        JSON.stringify({ error: "Asset not found in Cloudinary", public_id: targetPublicId }),
        { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }
    if (destroyed.status !== "ok") {
      logError("delete-media: cloudinaryDestroy failed", {
        targetPublicId,
        userId: user.id,
        httpStatus: destroyed.httpStatus,
        detail: destroyed.detail,
      })
      return new Response(
        JSON.stringify({ error: "Failed to delete asset from Cloudinary", public_id: targetPublicId }),
        { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders } }
      )
    }

    return new Response(
      JSON.stringify({ success: true, public_id: targetPublicId }),
      { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } }
    )
  } catch (err) {
    logError("delete-media error", err)
    return new Response(
      JSON.stringify({ error: "Something went wrong" }),
      { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } }
    )
  }
})

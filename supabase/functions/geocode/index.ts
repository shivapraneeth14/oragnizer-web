// Server-side geocoding proxy for the organizer event form.
//
// Why this exists: the browser used to call a public geocoder directly.
// Production CSP forbids that (connect-src only allows Supabase and a handful
// of services), and widening CSP would hand the provider every user's IP
// address. Instead the browser calls this authenticated function, which caches
// responses in `geocode_cache` and spaces outbound calls.
//
// Provider note: the free OpenStreetMap instances (Nominatim, Photon) reject
// requests originating from cloud providers, so this function is built for a
// keyed provider with a Nominatim-compatible shape (LocationIQ by default).
// `GEOCODER_BASE_URL` and `GEOCODER_PROVIDER` still allow pointing at a
// self-hosted instance.
//
// Contract:
//   POST { action: "search", q: "MG Road Bangalore" } -> { results: [...] }
//   POST { action: "reverse", lat: 12.97, lng: 77.59 } -> { label: string|null }
//
// Failure policy: provider problems return 200 with an empty payload. The event
// form then simply saves the pin coordinates instead of an address, so a
// provider outage can never block event creation.

import { optionalEnv, requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { getCorsHeaders } from "../_shared/cors.ts"
import { checkRateLimit, rateLimitResponse } from "../_shared/rate-limit.ts"
import { logError } from "../_shared/logger.ts"
import {
  buildReverseUrl,
  buildSearchUrl,
  cacheTtlSeconds,
  conciseLabel,
  DEFAULT_GEOCODER_BASE_URL,
  DEFAULT_USER_AGENT,
  isFresh,
  isValidLatLng,
  isValidQuery,
  MAX_RESULTS,
  MIN_QUERY_LEN,
  normaliseQuery,
  reverseCacheKey,
  searchCacheKey,
  toPlaceResults,
  type GeocodeResponse,
  type GeocodeSearchItem,
} from "../_shared/geocode.ts"

const supabaseUrl = requiredEnv("SUPABASE_URL")
const supabaseServiceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
const supabase = createClient(supabaseUrl, supabaseServiceKey)

const geocoderBaseUrl = optionalEnv("GEOCODER_BASE_URL") ?? DEFAULT_GEOCODER_BASE_URL
const geocoderApiKey = optionalEnv("GEOCODER_API_KEY")
const userAgent = optionalEnv("GEOCODER_USER_AGENT") ?? DEFAULT_USER_AGENT
const contactEmail = optionalEnv("GEOCODER_CONTACT_EMAIL")

const PROVIDER_TIMEOUT_MS = 8_000
// Public instances allow at most one request per second. Caching keeps real
// traffic far below this; the spacing guard protects the shared provider.
const MIN_OUTBOUND_INTERVAL_MS = 1_000
const PURGE_PROBABILITY = 0.02

let lastOutboundAt = 0

function json(payload: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

async function readCache(key: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase
    .from("geocode_cache")
    .select("response, expires_at")
    .eq("key", key)
    .maybeSingle()
  if (error) {
    logError("geocode cache read", error)
    return null
  }
  if (!data?.response) return null
  if (!isFresh(String(data.expires_at), Date.now())) return null
  return data.response as Record<string, unknown>
}

async function writeCache(key: string, response: unknown, ttlSeconds: number): Promise<void> {
  const expiresAt = new Date(Date.now() + ttlSeconds * 1_000).toISOString()
  const { error } = await supabase
    .from("geocode_cache")
    .upsert({ key, response, expires_at: expiresAt }, { onConflict: "key" })
  if (error) {
    logError("geocode cache write", error)
    return
  }
  // Cheap opportunistic cleanup; the table is tiny and stale rows are harmless.
  if (Math.random() < PURGE_PROBABILITY) {
    const { error: purgeError } = await supabase
      .from("geocode_cache")
      .delete()
      .lt("expires_at", new Date().toISOString())
    if (purgeError) logError("geocode cache purge", purgeError)
  }
}

/** Space outbound calls; caching keeps real traffic far below provider limits. */
async function awaitOutboundSlot(): Promise<void> {
  const waitMs = lastOutboundAt + MIN_OUTBOUND_INTERVAL_MS - Date.now()
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
  lastOutboundAt = Date.now()
}

async function callProvider(url: string): Promise<unknown | null> {
  await awaitOutboundSlot()
  try {
    const res = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "Accept-Language": "en",
        "User-Agent": userAgent,
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
    if (!res.ok) {
      // Status only: provider bodies are external and unredacted.
      logError("geocode provider status", new Error(`HTTP ${res.status}`))
      return null
    }
    return await res.json()
  } catch (err) {
    logError("geocode provider request", err)
    return null
  }
}

async function lookupSearch(query: string) {
  const key = searchCacheKey(query)
  const cached = await readCache(key)
  if (cached && Array.isArray(cached.results)) {
    return cached.results
  }
  const raw = await callProvider(buildSearchUrl(geocoderBaseUrl, query, MAX_RESULTS, geocoderApiKey, contactEmail))
  const results = toPlaceResults(raw as GeocodeSearchItem[] | null)
  if (results.length > 0) {
    await writeCache(key, { results }, cacheTtlSeconds("search"))
  }
  return results
}

async function lookupReverse(lat: number, lng: number) {
  const key = reverseCacheKey(lat, lng)
  const cached = await readCache(key)
  if (cached && "label" in cached) {
    return typeof cached.label === "string" ? cached.label : null
  }
  const raw = await callProvider(buildReverseUrl(geocoderBaseUrl, lat, lng, geocoderApiKey, contactEmail))
  const label = conciseLabel(raw as GeocodeResponse | null)
  if (label) {
    await writeCache(key, { label }, cacheTtlSeconds("reverse"))
  }
  return label
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req)

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders })
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, corsHeaders)
  }

  // Authenticated callers only: this must never work as an open geocoding
  // proxy for anonymous traffic.
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  if (!token) {
    return json({ error: "Sign in to search for places." }, 401, corsHeaders)
  }
  const { data: { user }, error: authError } = await supabase.auth.getUser(token)
  if (authError || !user) {
    return json({ error: "Your session has expired. Sign in again." }, 401, corsHeaders)
  }

  // Rate limit per account, not per IP: one organizer hammering the form must
  // not consume the whole platform's quota.
  const rateLimit = await checkRateLimit(user.id, "geocode")
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit.retryAfter)

  let body: Record<string, unknown>
  try {
    const parsed = await req.json()
    if (!parsed || typeof parsed !== "object") throw new Error("not an object")
    body = parsed as Record<string, unknown>
  } catch {
    return json({ error: "Invalid request body." }, 400, corsHeaders)
  }

  try {
    if (body.action === "search") {
      const query = normaliseQuery(typeof body.q === "string" ? body.q : "")
      if (!isValidQuery(query)) {
        return json(
          { error: `Enter at least ${MIN_QUERY_LEN} characters to search.` },
          400,
          corsHeaders,
        )
      }
      const results = await lookupSearch(query)
      return json({ results }, 200, corsHeaders)
    }

    if (body.action === "reverse") {
      const lat = Number(body.lat)
      const lng = Number(body.lng)
      if (!isValidLatLng(lat, lng)) {
        return json({ error: "Invalid coordinates." }, 400, corsHeaders)
      }
      const label = await lookupReverse(lat, lng)
      return json({ label }, 200, corsHeaders)
    }

    return json({ error: "Unknown action." }, 400, corsHeaders)
  } catch (err) {
    logError("geocode handler", err)
    return json({ results: [], label: null }, 200, corsHeaders)
  }
})

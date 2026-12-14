// Pure helpers shared by the geocode edge function and its contract tests.
//
// IMPORTANT: this module performs no I/O and reads no environment variables.
// CI runs `deno test supabase/tests` without secrets, so importing anything
// here must never require configuration.

export const MIN_QUERY_LEN = 3
export const MAX_QUERY_LEN = 200
export const MAX_RESULTS = 5
export const COORDINATE_PRECISION = 5

// OpenStreetMap's usage policy asks clients to cache results. Search results
// change slowly; reverse lookups (a point -> address) change even more slowly.
export const SEARCH_TTL_SECONDS = 30 * 24 * 60 * 60
export const REVERSE_TTL_SECONDS = 90 * 24 * 60 * 60

export const DEFAULT_GEOCODER_BASE_URL = "https://nominatim.openstreetmap.org"
// Nominatim requires an identifying User-Agent for automated traffic.
export const DEFAULT_USER_AGENT = "chigzo-geocoder/1.0 (+https://chigzo.com)"

export type GeocodeKind = "search" | "reverse"

export interface GeocodeAddress {
  road?: string
  pedestrian?: string
  neighbourhood?: string
  suburb?: string
  hamlet?: string
  village?: string
  town?: string
  city?: string
  county?: string
  state?: string
}

export interface GeocodeResponse {
  display_name?: string
  address?: GeocodeAddress
}

export interface GeocodeSearchItem extends GeocodeResponse {
  lat?: string
  lon?: string
}

export interface PlaceResult {
  label: string
  lat: number
  lng: number
}

/** Collapse whitespace so trivial formatting differences share a cache entry. */
export function normaliseQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, " ")
}

export function isValidQuery(raw: string): boolean {
  const length = normaliseQuery(raw).length
  return length >= MIN_QUERY_LEN && length <= MAX_QUERY_LEN
}

export function isValidLatLng(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    Number.isFinite(lng) && lng >= -180 && lng <= 180
  )
}

/** Round a coordinate to a stable precision so nearby pins share a cache row. */
export function roundCoordinate(value: number): number {
  const factor = 10 ** COORDINATE_PRECISION
  const rounded = Math.round(value * factor) / factor
  // Normalise -0 to 0 so the cache key never differs by sign.
  return rounded === 0 ? 0 : rounded
}

export function searchCacheKey(raw: string): string {
  return `search:${normaliseQuery(raw).toLowerCase()}`
}

export function reverseCacheKey(lat: number, lng: number): string {
  return `reverse:${roundCoordinate(lat)},${roundCoordinate(lng)}`
}

export function cacheTtlSeconds(kind: GeocodeKind): number {
  return kind === "search" ? SEARCH_TTL_SECONDS : REVERSE_TTL_SECONDS
}

/** A cached row is only usable while its stored expiry is still in the future. */
export function isFresh(expiresAt: string, nowMs: number): boolean {
  const parsed = Date.parse(expiresAt)
  if (!Number.isFinite(parsed)) return false
  return parsed > nowMs
}

function normaliseBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "")
}

export function buildSearchUrl(
  baseUrl: string,
  query: string,
  limit: number = MAX_RESULTS,
): string {
  const url = new URL(`${normaliseBaseUrl(baseUrl)}/search`)
  url.searchParams.set("format", "jsonv2")
  url.searchParams.set("q", normaliseQuery(query))
  url.searchParams.set("limit", String(limit))
  url.searchParams.set("addressdetails", "1")
  return url.toString()
}

export function buildReverseUrl(baseUrl: string, lat: number, lng: number): string {
  const url = new URL(`${normaliseBaseUrl(baseUrl)}/reverse`)
  url.searchParams.set("format", "jsonv2")
  url.searchParams.set("lat", String(roundCoordinate(lat)))
  url.searchParams.set("lon", String(roundCoordinate(lng)))
  url.searchParams.set("zoom", "18")
  url.searchParams.set("addressdetails", "1")
  return url.toString()
}

/**
 * Build a short, human-readable address. Provider payloads can be noisy
 * ("MG Road, Shivajinagar, Bangalore North, Bengaluru, Karnataka, 560001,
 * India"), so only the most specific street-level part plus the city/state is
 * kept. Returns null when the payload carries nothing displayable.
 */
export function conciseLabel(data: GeocodeResponse | null | undefined): string | null {
  if (!data) return null
  const a = data.address ?? {}
  const primary =
    a.road || a.pedestrian || a.neighbourhood || a.suburb || a.hamlet || a.village || a.town || a.city
  const secondary = a.city || a.town || a.village || a.county || a.state
  const parts: string[] = []
  if (primary) parts.push(primary)
  if (secondary && secondary !== primary) parts.push(secondary)
  const label = parts.join(", ")
  if (label) return label
  const display = data.display_name?.trim()
  return display ? display : null
}

/**
 * Normalise provider search hits into the shape the app consumes. Invalid
 * coordinates and unlabelable hits are dropped rather than surfaced as
 * "undefined, NaN" options.
 */
export function toPlaceResults(
  items: GeocodeSearchItem[] | null | undefined,
  limit: number = MAX_RESULTS,
): PlaceResult[] {
  if (!Array.isArray(items)) return []
  const results: PlaceResult[] = []
  for (const item of items) {
    if (!item) continue
    const lat = Number(item.lat)
    const lng = Number(item.lon)
    if (!isValidLatLng(lat, lng)) continue
    const label = item.display_name?.trim() || conciseLabel(item)
    if (!label) continue
    results.push({ label, lat, lng })
    if (results.length >= limit) break
  }
  return results
}

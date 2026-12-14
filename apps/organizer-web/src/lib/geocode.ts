import { supabase } from "../supabase"

export interface PlaceResult {
  label: string
  lat: number
  lng: number
}

interface GeocodePayload {
  results?: unknown
  label?: unknown
}

const TIMEOUT_MS = 8_000
const MIN_QUERY_LEN = 3
const MAX_RESULTS = 5

/**
 * Talk to our own `geocode` edge function.
 *
 * The browser deliberately never contacts OpenStreetMap directly: production
 * CSP forbids it, and proxying keeps users' IP addresses away from the provider.
 * Every failure path degrades quietly — place search returns an empty list and
 * reverse geocoding returns null, so the event form can always still save the
 * pin coordinates.
 */
async function callGeocode(body: Record<string, unknown>): Promise<GeocodePayload | null> {
  try {
    const { data, error } = await supabase.functions.invoke("geocode", {
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (error) return null
    return (data ?? null) as GeocodePayload | null
  } catch {
    return null
  }
}

export async function reverseGeocode(lat: number, lng: number): Promise<string | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  const data = await callGeocode({ action: "reverse", lat, lng })
  const label = typeof data?.label === "string" ? data.label.trim() : ""
  return label || null
}

export async function searchPlaces(query: string): Promise<PlaceResult[]> {
  const q = query.trim()
  if (q.length < MIN_QUERY_LEN) return []

  const data = await callGeocode({ action: "search", q })
  if (!Array.isArray(data?.results)) return []

  const results: PlaceResult[] = []
  for (const item of data.results) {
    if (!item || typeof item !== "object") continue
    const entry = item as { label?: unknown; lat?: unknown; lng?: unknown }
    const label = typeof entry.label === "string" ? entry.label.trim() : ""
    const lat = Number(entry.lat)
    const lng = Number(entry.lng)
    if (!label) continue
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue
    results.push({ label, lat, lng })
    if (results.length >= MAX_RESULTS) break
  }
  return results
}

/**
 * Google Places / Geocoding helpers for the organizer event form.
 *
 * Search, address resolution and reverse geocoding used to go through our own
 * Supabase `geocode` edge function (LocationIQ). That proxy existed because the
 * browser was not allowed to call a geocoder directly. Google Maps is the map
 * provider now, so the widget talks to Google directly with the restricted
 * browser key.
 *
 * Everything here is defensive: Google responses are normalised, malformed
 * entries are dropped, and every failure resolves to an empty list or `null`
 * so the form can still save the pin coordinates.
 */

export interface PlaceResult {
  label: string
  lat: number
  lng: number
  placeId?: string
}

export interface PlaceSuggestion {
  placeId: string
  /** Single-line label shown in the dropdown. */
  label: string
  /** Bold part of the label (venue / street). */
  mainText: string
  /** Muted part of the label (locality / city). */
  secondaryText: string
  /** Which Google API produced the suggestion. */
  source: "autocomplete" | "legacy"
  /** Opaque provider object kept so the selection can be resolved. */
  raw: unknown
}

export interface LatLng {
  lat: number
  lng: number
}

/** Over-fetch a little: the dropdown shows more than the old five results. */
export const MAX_SUGGESTIONS = 10
export const MIN_QUERY_LEN = 3
/** Bias suggestions towards the area the organizer is currently looking at. */
export const SEARCH_BIAS_RADIUS_METERS = 50_000
const REQUEST_TIMEOUT_MS = 8_000

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    isFiniteNumber(lat) && lat >= -90 && lat <= 90 &&
    isFiniteNumber(lng) && lng >= -180 && lng <= 180
  )
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null
}

function readText(value: unknown): string {
  if (typeof value === "string") return value.trim()
  const record = asRecord(value)
  if (!record) return ""
  const text = record.text
  return typeof text === "string" ? text.trim() : ""
}

/** "Venue name, Locality" with the duplicate collapsed away. */
export function joinLabel(mainText: string, secondaryText: string): string {
  const main = mainText.trim()
  const secondary = secondaryText.trim()
  if (main && secondary && main !== secondary) return `${main}, ${secondary}`
  return main || secondary
}

function fromAutocompleteSuggestion(raw: unknown): PlaceSuggestion | null {
  const record = asRecord(raw)
  if (!record) return null
  const prediction = asRecord(record.placePrediction)
  if (!prediction) return null

  const placeId = typeof prediction.placeId === "string" ? prediction.placeId.trim() : ""
  if (!placeId) return null

  const mainText = readText(prediction.mainText)
  const secondaryText = readText(prediction.secondaryText)
  const label = joinLabel(mainText, secondaryText) || readText(prediction.text)
  if (!label) return null

  return {
    placeId,
    label,
    mainText: mainText || label,
    secondaryText,
    source: "autocomplete",
    raw: prediction,
  }
}

function fromLegacyPrediction(raw: unknown): PlaceSuggestion | null {
  const record = asRecord(raw)
  if (!record) return null

  const placeId = typeof record.place_id === "string" ? record.place_id.trim() : ""
  if (!placeId) return null

  const formatting = asRecord(record.structured_formatting)
  const mainText = typeof formatting?.main_text === "string" ? formatting.main_text.trim() : ""
  const secondaryText = typeof formatting?.secondary_text === "string" ? formatting.secondary_text.trim() : ""
  const description = typeof record.description === "string" ? record.description.trim() : ""
  const label = joinLabel(mainText, secondaryText) || description
  if (!label) return null

  return {
    placeId,
    label,
    mainText: mainText || label,
    secondaryText,
    source: "legacy",
    raw: record,
  }
}

/**
 * Normalise either API's payload into one shape, dropping unusable entries and
 * duplicate place IDs, and capping the list at {@link MAX_SUGGESTIONS}.
 */
export function normalizeSuggestions(
  predictions: readonly unknown[] | null | undefined,
  source: PlaceSuggestion["source"],
): PlaceSuggestion[] {
  if (!Array.isArray(predictions)) return []
  const results: PlaceSuggestion[] = []
  const seen = new Set<string>()

  for (const raw of predictions) {
    const suggestion = source === "autocomplete"
      ? fromAutocompleteSuggestion(raw)
      : fromLegacyPrediction(raw)
    if (!suggestion) continue
    if (seen.has(suggestion.placeId)) continue
    seen.add(suggestion.placeId)
    results.push(suggestion)
    if (results.length >= MAX_SUGGESTIONS) break
  }

  return results
}

interface AddressComponent {
  long_name?: unknown
  short_name?: unknown
  types?: unknown
}

/**
 * Keep only the street-level part plus the locality, mirroring the old
 * LocationIQ output ("MG Road, Bengaluru") instead of Google's long
 * "MG Road, Shivajinagar, Bengaluru North, Bengaluru, Karnataka 560001, India".
 */
export function conciseAddress(
  components: readonly AddressComponent[] | null | undefined,
  formattedAddress?: string | null,
): string | null {
  if (Array.isArray(components)) {
    const byType = new Map<string, string>()
    for (const component of components) {
      if (!component || typeof component !== "object") continue
      const name = typeof component.long_name === "string" ? component.long_name.trim() : ""
      if (!name || !Array.isArray(component.types)) continue
      for (const type of component.types) {
        if (typeof type === "string" && !byType.has(type)) byType.set(type, name)
      }
    }

    const primary =
      byType.get("route") ||
      byType.get("premise") ||
      byType.get("neighborhood") ||
      byType.get("sublocality_level_2") ||
      byType.get("sublocality_level_1") ||
      byType.get("locality") ||
      ""
    const secondary =
      byType.get("locality") ||
      byType.get("administrative_area_level_2") ||
      byType.get("administrative_area_level_1") ||
      ""

    const label = joinLabel(primary, secondary)
    if (label) return label
  }

  const formatted = formattedAddress?.trim()
  return formatted ? formatted : null
}

/** Wrap Google's callback-style Geocoder in a promise. */
export function geocode(
  geocoder: google.maps.Geocoder,
  request: google.maps.GeocoderRequest,
): Promise<google.maps.GeocoderResult[]> {
  return new Promise((resolve) => {
    geocoder.geocode(request, (results, status) => {
      if (status === "OK" && Array.isArray(results) && results.length > 0) {
        resolve(results)
      } else {
        resolve([])
      }
    })
  })
}

async function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), REQUEST_TIMEOUT_MS)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface SuggestionOptions {
  center?: LatLng | null
  sessionToken?: google.maps.places.AutocompleteSessionToken
}

/**
 * Ask Google for place suggestions.
 *
 * Uses Places API (New) `AutocompleteSuggestion` when the loaded library
 * provides it, and falls back to the legacy `AutocompleteService` otherwise.
 * Throws only when Google itself fails; an empty array means "no matches".
 */
export async function fetchSuggestions(
  places: typeof google.maps.places,
  input: string,
  options: SuggestionOptions = {},
): Promise<PlaceSuggestion[]> {
  const query = input.trim()
  if (query.length < MIN_QUERY_LEN) return []

  const base: google.maps.places.AutocompleteRequest = {
    input: query,
    language: "en",
  }
  if (options.sessionToken) base.sessionToken = options.sessionToken
  if (options.center && isValidLatLng(options.center.lat, options.center.lng)) {
    base.locationBias = {
      center: { lat: options.center.lat, lng: options.center.lng },
      radius: SEARCH_BIAS_RADIUS_METERS,
    }
  }

  const newApi = places.AutocompleteSuggestion
  if (newApi && typeof newApi.fetchAutocompleteSuggestions === "function") {
    const response = await withTimeout(newApi.fetchAutocompleteSuggestions(base), { suggestions: [] })
    return normalizeSuggestions(response?.suggestions ?? [], "autocomplete")
  }

  const service = new places.AutocompleteService()
  const legacyRequest: google.maps.places.AutocompletionRequest = {
    input: query,
    language: "en",
  }
  if (options.sessionToken) legacyRequest.sessionToken = options.sessionToken
  if (base.locationBias) legacyRequest.locationBias = base.locationBias
  const response = await withTimeout(
    new Promise<google.maps.places.AutocompleteResponse>((resolve) => {
      service.getPlacePredictions(legacyRequest, (predictions) => resolve({ predictions: predictions ?? [] }))
    }),
    { predictions: [] },
  )
  return normalizeSuggestions(response.predictions, "legacy")
}

function coordsFromLatLng(value: unknown): LatLng | null {
  const record = asRecord(value)
  if (!record) return null
  const lat = typeof record.lat === "function" ? (record.lat as () => number)() : record.lat
  const lng = typeof record.lng === "function" ? (record.lng as () => number)() : record.lng
  return isValidLatLng(lat, lng) ? { lat: lat as number, lng: lng as number } : null
}

/**
 * Turn a suggestion into exact coordinates plus the readable address.
 * Resolves to `null` when Google cannot supply a location, so the caller can
 * keep the current pin instead of dropping the user at 0,0.
 */
export async function resolveSuggestion(
  suggestion: PlaceSuggestion,
  deps: { places: typeof google.maps.places; geocoder: google.maps.Geocoder },
): Promise<PlaceResult | null> {
  if (suggestion.source === "autocomplete") {
    try {
      const prediction = suggestion.raw as google.maps.places.PlacePrediction
      const place = prediction.toPlace()
      await withTimeout(place.fetchFields({ fields: ["location", "formattedAddress", "displayName"] }), { place })
      const coords = coordsFromLatLng(place.location)
      if (coords) {
        const label =
          joinLabel(place.displayName ?? "", suggestion.secondaryText) ||
          conciseAddress(null, place.formattedAddress) ||
          suggestion.label
        return { ...coords, label, placeId: place.id || suggestion.placeId }
      }
    } catch {
      // Fall through to the Place ID geocode below.
    }
  }

  const results = await withTimeout(
    geocode(deps.geocoder, { placeId: suggestion.placeId }),
    [] as google.maps.GeocoderResult[],
  )
  const first = results[0]
  const coords = coordsFromLatLng(first?.geometry?.location)
  if (!coords) return null
  return {
    ...coords,
    label: conciseAddress(first.address_components, first.formatted_address) || suggestion.label,
    placeId: suggestion.placeId,
  }
}

/** Readable address for a dropped pin. `null` keeps the form's blank address. */
export async function reverseGeocode(
  geocoder: google.maps.Geocoder,
  lat: number,
  lng: number,
): Promise<string | null> {
  if (!isValidLatLng(lat, lng)) return null
  const results = await withTimeout(
    geocode(geocoder, { location: { lat, lng } }),
    [] as google.maps.GeocoderResult[],
  )
  const first = results[0]
  if (!first) return null
  return conciseAddress(first.address_components, first.formatted_address)
}

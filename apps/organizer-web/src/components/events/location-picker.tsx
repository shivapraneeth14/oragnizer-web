import { useCallback, useEffect, useRef, useState } from "react"
import { APIProvider, Map, Marker, useApiIsLoaded, useMap, useMapsLibrary } from "@vis.gl/react-google-maps"
import { env } from "../../config"
import { useDebouncedValue } from "../../hooks/use-debounced-value"
import {
  fetchSuggestions,
  isValidLatLng,
  MIN_QUERY_LEN,
  resolveSuggestion,
  reverseGeocode,
  type LatLng,
  type PlaceResult,
  type PlaceSuggestion,
} from "../../lib/google-places"

const DEFAULT_CENTER: LatLng = { lat: 17.385, lng: 78.4867 }
const DEFAULT_ZOOM = 12
const FOCUS_ZOOM = 16

/** Brand-green pin, drawn as a vector symbol so it stays crisp at any zoom. */
const PIN_PATH =
  "M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"

function parseCoord(value: string): number | null {
  if (!value.trim()) return null
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

function pinSymbol(): google.maps.Symbol | undefined {
  const maps = (window as unknown as { google?: typeof google }).google?.maps
  if (!maps?.Point) return undefined
  return {
    path: PIN_PATH,
    fillColor: "#183D35",
    fillOpacity: 1,
    strokeColor: "#ffffff",
    strokeWeight: 1.5,
    scale: 1.5,
    anchor: new maps.Point(12, 22),
  }
}

/**
 * Keep the camera on the pin.
 *
 * The form's coordinates are the single source of truth: a map click, a search
 * selection and an existing event all land in the same two fields. Watching
 * them here means the map can never drift away from what will be saved.
 */
function MapCamera({ lat, lng }: { lat: number | null; lng: number | null }) {
  const map = useMap()

  useEffect(() => {
    if (!map || lat == null || lng == null) return
    map.panTo({ lat, lng })
    if (map.getZoom() !== FOCUS_ZOOM) map.setZoom(FOCUS_ZOOM)
  }, [map, lat, lng])

  return null
}

interface MapSurfaceProps {
  lat: number | null
  lng: number | null
  hasPin: boolean
  onPick: (coords: LatLng) => void
}

function MapSurface({ lat, lng, hasPin, onPick }: MapSurfaceProps) {
  const initialCenter = useRef<google.maps.LatLngLiteral>(
    isValidLatLng(lat, lng) ? { lat: lat as number, lng: lng as number } : DEFAULT_CENTER,
  )

  return (
    <Map
      defaultCenter={initialCenter.current}
      defaultZoom={hasPin ? FOCUS_ZOOM : DEFAULT_ZOOM}
      gestureHandling="greedy"
      mapTypeControl={false}
      fullscreenControl={false}
      streetViewControl={false}
      clickableIcons={false}
      className="h-full w-full"
      onClick={(event) => {
        const point = event.detail.latLng
        if (point) onPick({ lat: point.lat, lng: point.lng })
      }}
    >
      <MapCamera lat={lat} lng={lng} />
      {hasPin && lat != null && lng != null && <Marker position={{ lat, lng }} icon={pinSymbol()} />}
    </Map>
  )
}

interface SearchBoxProps {
  hasPin: boolean
  /** Pin position; used to bias suggestions towards what the organizer sees. */
  centerLat: number | null
  centerLng: number | null
  onSelect: (place: PlaceResult) => void
}

/**
 * Place search on top of the map.
 *
 * Results are fetched only after a short pause, a session token groups the
 * keystrokes into one billed session, and the highlighted suggestion is
 * resolved to exact coordinates before the form is touched.
 */
function SearchBox({ hasPin, centerLat, centerLng, onSelect }: SearchBoxProps) {
  const places = useMapsLibrary("places")
  const geocoding = useMapsLibrary("geocoding")
  const [query, setQuery] = useState("")
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [searching, setSearching] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const debouncedQuery = useDebouncedValue(query, 300)
  const sessionToken = useRef<google.maps.places.AutocompleteSessionToken | null>(null)
  const searchSeq = useRef(0)
  const mounted = useRef(true)
  const center = useRef<LatLng | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Keep the bias current without re-running the search every time the pin
  // moves (a map click would otherwise reopen the dropdown).
  useEffect(() => {
    center.current =
      centerLat != null && centerLng != null && isValidLatLng(centerLat, centerLng)
        ? { lat: centerLat, lng: centerLng }
        : null
  }, [centerLat, centerLng])

  // Clearing the pin (or starting a new event) resets the whole search.
  useEffect(() => {
    if (hasPin) return
    setQuery("")
    setSuggestions([])
    setOpen(false)
    setError(null)
    sessionToken.current = null
  }, [hasPin])

  useEffect(() => {
    const trimmed = debouncedQuery.trim()
    if (!places || trimmed.length < MIN_QUERY_LEN) {
      setSuggestions([])
      setSearching(false)
      return
    }

    if (!sessionToken.current) sessionToken.current = new places.AutocompleteSessionToken()
    const seq = ++searchSeq.current
    setSearching(true)
    setError(null)

    fetchSuggestions(places, trimmed, { sessionToken: sessionToken.current, center: center.current })
      .then((results) => {
        if (!mounted.current || seq !== searchSeq.current) return
        setSuggestions(results)
        setActive(results.length > 0 ? 0 : -1)
        setOpen(true)
      })
      .catch(() => {
        if (!mounted.current || seq !== searchSeq.current) return
        setSuggestions([])
        setOpen(true)
        setError("Search is unavailable right now. Check the map connection and try again.")
      })
      .finally(() => {
        if (!mounted.current || seq !== searchSeq.current) return
        setSearching(false)
      })
  }, [debouncedQuery, places])

  const reset = useCallback(() => {
    setQuery("")
    setSuggestions([])
    setOpen(false)
    setActive(-1)
    setError(null)
    sessionToken.current = null
  }, [])

  const choose = useCallback(
    async (suggestion: PlaceSuggestion) => {
      if (!places || !geocoding || resolving) return
      setResolving(true)
      setError(null)
      try {
        const geocoder = new geocoding.Geocoder()
        const place = await resolveSuggestion(suggestion, { places, geocoder })
        if (!mounted.current) return
        if (!place) {
          setError("Couldn't get the location for that place. Try another result.")
          return
        }
        onSelect(place)
        reset()
      } catch {
        if (mounted.current) setError("Couldn't get the location for that place. Try another result.")
      } finally {
        if (mounted.current) setResolving(false)
      }
    },
    [geocoding, places, reset, resolving, onSelect],
  )

  const showPanel =
    open && (searching || resolving || error !== null || suggestions.length > 0 || query.trim().length >= MIN_QUERY_LEN)

  return (
    <div className="relative z-20 mb-2">
      <svg
        className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-neutral-400"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.3-4.3" />
      </svg>
      <input
        type="text"
        role="combobox"
        aria-expanded={showPanel}
        aria-controls="place-suggestions"
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `place-suggestion-${active}` : undefined}
        aria-label="Search for a venue or address"
        value={query}
        placeholder="Search a place or address…"
        onChange={(event) => {
          setQuery(event.target.value)
          setOpen(true)
        }}
        onFocus={() => {
          if (suggestions.length > 0 || error) setOpen(true)
        }}
        onBlur={() => setTimeout(() => { if (mounted.current) setOpen(false) }, 150)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault()
            if (suggestions.length === 0) return
            setOpen(true)
            setActive((prev) => (prev + 1) % suggestions.length)
          } else if (event.key === "ArrowUp") {
            event.preventDefault()
            if (suggestions.length === 0) return
            setActive((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1))
          } else if (event.key === "Enter") {
            const chosen = suggestions[active] ?? suggestions[0]
            if (!chosen) return
            event.preventDefault()
            void choose(chosen)
          } else if (event.key === "Escape") {
            setOpen(false)
          }
        }}
        className="w-full rounded-lg border border-neutral-300 py-2 pl-9 pr-3 text-sm outline-none transition focus:border-cluvo-primary focus:ring-1 focus:ring-cluvo-primary/20"
      />
      {showPanel && (
        <div
          id="place-suggestions"
          role="listbox"
          aria-label="Place suggestions"
          className="absolute z-[1100] mt-1 w-full overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-lg"
        >
          {searching || resolving ? (
            <p className="px-3 py-2 text-xs text-neutral-500">
              {resolving ? "Getting the exact location…" : "Searching…"}
            </p>
          ) : error ? (
            <p className="px-3 py-2 text-xs text-red-600">{error}</p>
          ) : suggestions.length === 0 ? (
            <p className="px-3 py-2 text-xs text-neutral-500">No matches found.</p>
          ) : (
            suggestions.map((suggestion, index) => (
              <button
                key={suggestion.placeId}
                id={`place-suggestion-${index}`}
                type="button"
                role="option"
                aria-selected={index === active}
                onMouseEnter={() => setActive(index)}
                onClick={() => void choose(suggestion)}
                className={`block w-full px-3 py-2 text-left text-xs ${
                  index === active ? "bg-neutral-50" : ""
                }`}
              >
                <span className="block truncate text-neutral-800">{suggestion.mainText}</span>
                {suggestion.secondaryText && (
                  <span className="block truncate text-[11px] text-neutral-500">{suggestion.secondaryText}</span>
                )}
              </button>
            ))
          )}
          <div className="flex justify-end border-t border-neutral-100 px-2 py-1">
            {/* Required Google Places attribution. */}
            <img
              src="https://maps.gstatic.com/mapfiles/api-3/images/powered-by-google-on-white3.png"
              alt="Powered by Google"
              className="h-4 w-auto"
            />
          </div>
        </div>
      )}
    </div>
  )
}

export interface LocationPickerProps {
  latitude: string
  longitude: string
  /** A pin was dropped on the map; the address is being looked up. */
  onPick: (coords: LatLng) => void
  /** The picked pin now has a readable address (or none was found). */
  onAddress: (address: string | null) => void
  /** A search result was chosen; exact coordinates and label are provided. */
  onSelect: (place: PlaceResult) => void
}

interface PickerBodyProps extends LocationPickerProps {
  authFailed: boolean
  onAuthFailure: () => void
}

function PickerBody({ latitude, longitude, onPick, onAddress, onSelect, authFailed, onAuthFailure }: PickerBodyProps) {
  const apiLoaded = useApiIsLoaded()
  const geocoding = useMapsLibrary("geocoding")
  const addressSeq = useRef(0)
  const lat = parseCoord(latitude)
  const lng = parseCoord(longitude)
  const hasPin = isValidLatLng(lat, lng)

  // Google reports key/billing problems by calling this global callback.
  useEffect(() => {
    const globalWindow = window as unknown as { gm_authFailure?: () => void }
    const previous = globalWindow.gm_authFailure
    globalWindow.gm_authFailure = onAuthFailure
    return () => {
      globalWindow.gm_authFailure = previous
    }
  }, [onAuthFailure])

  const handlePick = useCallback(
    (coords: LatLng) => {
      onPick(coords)
      if (!geocoding) {
        onAddress(null)
        return
      }
      const seq = ++addressSeq.current
      reverseGeocode(new geocoding.Geocoder(), coords.lat, coords.lng)
        .then((address) => {
          if (seq !== addressSeq.current) return
          onAddress(address)
        })
        .catch(() => {
          if (seq !== addressSeq.current) return
          onAddress(null)
        })
    },
    [geocoding, onAddress, onPick],
  )

  return (
    <>
      <SearchBox
        hasPin={hasPin}
        centerLat={hasPin ? lat : null}
        centerLng={hasPin ? lng : null}
        onSelect={onSelect}
      />
      <div className="relative z-0 h-56 overflow-hidden rounded-lg border border-neutral-200">
        {!apiLoaded && !authFailed && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-neutral-50 text-xs text-neutral-500">
            Loading map…
          </div>
        )}
        {authFailed ? (
          <div className="flex h-full items-center justify-center bg-neutral-50 px-4 text-center text-xs text-neutral-600">
            The map couldn't load. Check that the Google Maps key allows this website.
          </div>
        ) : apiLoaded ? (
          <MapSurface lat={hasPin ? lat : null} lng={hasPin ? lng : null} hasPin={hasPin} onPick={handlePick} />
        ) : null}
      </div>
    </>
  )
}

export default function LocationPicker(props: LocationPickerProps) {
  const [authFailed, setAuthFailed] = useState(false)
  const handleAuthFailure = useCallback(() => setAuthFailed(true), [])

  return (
    <APIProvider apiKey={env.googleMapsApiKey} onError={handleAuthFailure}>
      <PickerBody {...props} authFailed={authFailed} onAuthFailure={handleAuthFailure} />
    </APIProvider>
  )
}

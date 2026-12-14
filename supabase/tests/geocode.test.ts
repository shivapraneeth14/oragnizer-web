// Geocoder helper contract tests.
// Run: deno test --allow-read --allow-env --no-lock --node-modules-dir=none supabase/tests
//
// These cover the pure logic behind the `geocode` edge function: cache keys,
// cache freshness, label shaping, result validation and provider URLs. The
// function's live behaviour (auth, rate limiting, cache table) is exercised by
// deployment verification, not here.

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import {
  buildReverseUrl,
  buildSearchUrl,
  cacheTtlSeconds,
  conciseLabel,
  isFresh,
  isValidLatLng,
  isValidQuery,
  MAX_QUERY_LEN,
  MAX_RESULTS,
  MIN_QUERY_LEN,
  normaliseQuery,
  REVERSE_TTL_SECONDS,
  reverseCacheKey,
  roundCoordinate,
  searchLabel,
  SEARCH_TTL_SECONDS,
  searchCacheKey,
  toPlaceResults,
} from "../functions/_shared/geocode.ts"

Deno.test("normaliseQuery trims and collapses whitespace", () => {
  assertEquals(normaliseQuery("  MG   Road\tBangalore "), "MG Road Bangalore")
  assertEquals(normaliseQuery(""), "")
})

Deno.test("isValidQuery enforces length bounds", () => {
  assert(!isValidQuery("ab"))
  assertEquals("abc".length, MIN_QUERY_LEN)
  assert(isValidQuery("abc"))
  assert(isValidQuery("x".repeat(MAX_QUERY_LEN)))
  assert(!isValidQuery("x".repeat(MAX_QUERY_LEN + 1)))
  // Whitespace-only padding must not count towards the minimum.
  assert(!isValidQuery("   a   "))
})

Deno.test("isValidLatLng rejects out-of-range and non-finite values", () => {
  assert(isValidLatLng(17.33422, 78.54469))
  assert(isValidLatLng(-90, -180))
  assert(isValidLatLng(90, 180))
  assert(!isValidLatLng(90.0001, 0))
  assert(!isValidLatLng(0, 180.0001))
  assert(!isValidLatLng(Number.NaN, 0))
  assert(!isValidLatLng(Number.POSITIVE_INFINITY, 0))
})

Deno.test("roundCoordinate is stable at five decimals", () => {
  assertEquals(roundCoordinate(17.334219999), 17.33422)
  assertEquals(roundCoordinate(-0), 0)
  // Nearby pins share a cache entry.
  assertEquals(roundCoordinate(17.3342201), roundCoordinate(17.3342204))
})

Deno.test("cache keys are normalised", () => {
  assertEquals(searchCacheKey("  MG  Road "), "search:mg road")
  assertEquals(searchCacheKey("MG Road"), searchCacheKey("mg   road"))
  assertEquals(reverseCacheKey(17.33422, 78.54469), "reverse:17.33422,78.54469")
  assertEquals(
    reverseCacheKey(17.33422001, 78.54469002),
    reverseCacheKey(17.33422004, 78.54469005),
  )
})

Deno.test("cache TTLs favour long-lived reverse lookups", () => {
  assertEquals(cacheTtlSeconds("search"), SEARCH_TTL_SECONDS)
  assertEquals(cacheTtlSeconds("reverse"), REVERSE_TTL_SECONDS)
  assert(REVERSE_TTL_SECONDS > SEARCH_TTL_SECONDS)
})

Deno.test("isFresh compares expiry against now", () => {
  const now = Date.parse("2026-12-14T00:00:00.000Z")
  assert(isFresh("2026-12-15T00:00:00.000Z", now))
  assert(!isFresh("2026-12-13T00:00:00.000Z", now))
  // Exactly at the boundary counts as stale.
  assert(!isFresh("2026-12-14T00:00:00.000Z", now))
  assert(!isFresh("not a date", now))
})

Deno.test("conciseLabel keeps street plus city", () => {
  assertEquals(
    conciseLabel({
      display_name: "MG Road, Shivajinagar, Bengaluru, Karnataka, 560001, India",
      address: { road: "MG Road", city: "Bengaluru", state: "Karnataka" },
    }),
    "MG Road, Bengaluru",
  )
})

Deno.test("conciseLabel never repeats the city", () => {
  assertEquals(
    conciseLabel({
      display_name: "Bengaluru, Karnataka, India",
      address: { city: "Bengaluru", state: "Karnataka" },
    }),
    "Bengaluru",
  )
  // City used as both primary and secondary must collapse to one part.
  assertEquals(conciseLabel({ address: { city: "Bengaluru" } }), "Bengaluru")
})

Deno.test("conciseLabel falls back to display_name then null", () => {
  assertEquals(conciseLabel({ display_name: "Somewhere, India" }), "Somewhere, India")
  assertEquals(conciseLabel({ display_name: "   " }), null)
  assertEquals(conciseLabel({}), null)
  assertEquals(conciseLabel(null), null)
})

Deno.test("toPlaceResults drops unusable hits and caps the list", () => {
  const results = toPlaceResults([
    { display_name: "A", lat: "12.97", lon: "77.59" },
    { display_name: "Bad lat", lat: "oops", lon: "77.59" },
    { display_name: "Out of range", lat: "200", lon: "77.59" },
    { display_name: "   ", lat: "12.98", lon: "77.60" },
    { display_name: "B", lat: "12.99", lon: "77.61" },
    { display_name: "C", lat: "13.00", lon: "77.62" },
    { display_name: "D", lat: "13.01", lon: "77.63" },
    { display_name: "E", lat: "13.02", lon: "77.64" },
  ])
  assertEquals(results.length, MAX_RESULTS)
  assertEquals(results[0], { label: "A", lat: 12.97, lng: 77.59 })
  assertEquals(results[1], { label: "B", lat: 12.99, lng: 77.61 })
})

Deno.test("toPlaceResults prefers the short label over a verbose display_name", () => {
  const [first] = toPlaceResults([
    {
      display_name:
        "Mahatma Gandhi Road, Shanthala Nagar, Ashokanagar, Bengaluru Central City Corporation, Bengaluru, Bangalore North, Bengaluru Urban, Karnataka, 560001, India",
      address: { road: "Mahatma Gandhi Road", city: "Bengaluru", state: "Karnataka" },
      lat: "12.9755264",
      lon: "77.6067902",
    },
  ])
  assertEquals(first.label, "Mahatma Gandhi Road, Bengaluru")
})

Deno.test("searchLabel adds the locality so same-street hits differ", () => {
  assertEquals(
    searchLabel({
      address: { road: "Mahatma Gandhi Road", suburb: "Shanthala Nagar", city: "Bengaluru" },
      display_name: "long verbose name",
    }),
    "Mahatma Gandhi Road, Shanthala Nagar, Bengaluru",
  )
  assertEquals(
    searchLabel({
      address: { road: "Mahatma Gandhi Road", suburb: "Craig Park Layout", city: "Bengaluru" },
    }),
    "Mahatma Gandhi Road, Craig Park Layout, Bengaluru",
  )
  // No repeated parts when the provider reuses the same value.
  assertEquals(
    searchLabel({ address: { road: "MG Road", suburb: "MG Road", city: "Bengaluru" } }),
    "MG Road, Bengaluru",
  )
})

Deno.test("toPlaceResults skips duplicate labels", () => {
  const results = toPlaceResults([
    { display_name: "Same place", lat: "12.97", lon: "77.59" },
    { display_name: "Same place", lat: "12.98", lon: "77.60" },
    { display_name: "Other place", lat: "12.99", lon: "77.61" },
  ])
  assertEquals(results.map((r) => r.label), ["Same place", "Other place"])
})

Deno.test("toPlaceResults handles non-array payloads", () => {
  assertEquals(toPlaceResults(null), [])
  assertEquals(toPlaceResults(undefined), [])
  assertEquals(toPlaceResults([] as never[]), [])
})

Deno.test("buildSearchUrl encodes the query and asks for address details", () => {
  const url = new URL(buildSearchUrl("https://nominatim.openstreetmap.org", "MG Road, Bangalore"))
  assertEquals(url.pathname, "/search")
  assertEquals(url.searchParams.get("q"), "MG Road, Bangalore")
  assertEquals(url.searchParams.get("format"), "json")
  assertEquals(url.searchParams.get("limit"), String(MAX_RESULTS))
  assertEquals(url.searchParams.get("addressdetails"), "1")
})

Deno.test("buildSearchUrl adds provider credentials only when configured", () => {
  const keyed = new URL(
    buildSearchUrl("https://us1.locationiq.com/v1", "MG Road", 5, "pk_test_123", "ops@chigzo.com"),
  )
  assertEquals(keyed.searchParams.get("key"), "pk_test_123")
  assertEquals(keyed.searchParams.get("email"), "ops@chigzo.com")

  const unkeyed = new URL(buildSearchUrl("https://self.example.com", "MG Road"))
  assertEquals(unkeyed.searchParams.get("key"), null)
  assertEquals(unkeyed.searchParams.get("email"), null)
})

Deno.test("buildSearchUrl tolerates a trailing slash on the base URL", () => {
  const withSlash = buildSearchUrl("https://geo.example.com/", "MG Road")
  const withoutSlash = buildSearchUrl("https://geo.example.com", "MG Road")
  assertEquals(withSlash, withoutSlash)
  assertStringIncludes(withSlash, "https://geo.example.com/search?")
})

Deno.test("buildReverseUrl adds provider credentials only when configured", () => {
  const keyed = new URL(
    buildReverseUrl("https://us1.locationiq.com/v1", 17.33422, 78.54469, "pk_test_123"),
  )
  assertEquals(keyed.searchParams.get("key"), "pk_test_123")
  assert(keyed.searchParams.get("format") === "json")
})

Deno.test("buildReverseUrl rounds coordinates and requests street zoom", () => {
  const url = new URL(buildReverseUrl("https://nominatim.openstreetmap.org", 17.3342201, 78.5446902))
  assertEquals(url.pathname, "/reverse")
  assertEquals(url.searchParams.get("lat"), "17.33422")
  assertEquals(url.searchParams.get("lon"), "78.54469")
  assertEquals(url.searchParams.get("zoom"), "18")
  assertEquals(url.searchParams.get("addressdetails"), "1")
})

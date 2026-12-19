import { describe, it, expect, vi } from "vitest"
import {
  conciseAddress,
  fetchSuggestions,
  geocode,
  isValidLatLng,
  joinLabel,
  MAX_SUGGESTIONS,
  normalizeSuggestions,
  resolveSuggestion,
  reverseGeocode,
  type PlaceSuggestion,
} from "./google-places"

const newSuggestion = (placeId: string, main: string, secondary = "") => ({
  placePrediction: {
    placeId,
    mainText: { text: main },
    secondaryText: { text: secondary },
    text: { text: `${main}${secondary ? `, ${secondary}` : ""}` },
  },
})

const legacySuggestion = (placeId: string, main: string, secondary = "") => ({
  place_id: placeId,
  description: `${main}${secondary ? `, ${secondary}` : ""}`,
  structured_formatting: { main_text: main, secondary_text: secondary },
})

describe("normalizeSuggestions", () => {
  it("normalises Places API (New) suggestions", () => {
    const results = normalizeSuggestions([newSuggestion("p1", "Chinnaswamy Stadium", "Bengaluru")], "autocomplete")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      placeId: "p1",
      label: "Chinnaswamy Stadium, Bengaluru",
      mainText: "Chinnaswamy Stadium",
      secondaryText: "Bengaluru",
      source: "autocomplete",
    })
  })

  it("normalises legacy AutocompleteService predictions", () => {
    const results = normalizeSuggestions([legacySuggestion("p2", "MG Road", "Bengaluru")], "legacy")
    expect(results[0]).toMatchObject({ placeId: "p2", source: "legacy", label: "MG Road, Bengaluru" })
  })

  it("drops malformed and duplicate entries and caps the list", () => {
    const many = Array.from({ length: MAX_SUGGESTIONS + 5 }, (_, i) => newSuggestion(`p${i}`, `Place ${i}`))
    const results = normalizeSuggestions(
      [null, {}, { placePrediction: {} }, ...many, newSuggestion("p0", "Duplicate")],
      "autocomplete",
    )
    expect(results).toHaveLength(MAX_SUGGESTIONS)
    expect(results.map((r) => r.placeId)).not.toContain(undefined)
  })

  it("returns an empty list for non-arrays", () => {
    expect(normalizeSuggestions(null, "autocomplete")).toEqual([])
    expect(normalizeSuggestions(undefined, "legacy")).toEqual([])
  })
})

describe("labels and coordinates", () => {
  it("joins without duplicating identical parts", () => {
    expect(joinLabel("MG Road", "Bengaluru")).toBe("MG Road, Bengaluru")
    expect(joinLabel("Bengaluru", "Bengaluru")).toBe("Bengaluru")
    expect(joinLabel("", "Bengaluru")).toBe("Bengaluru")
  })

  it("accepts only real coordinates", () => {
    expect(isValidLatLng(12.97, 77.59)).toBe(true)
    expect(isValidLatLng(-90, 180)).toBe(true)
    expect(isValidLatLng(91, 0)).toBe(false)
    expect(isValidLatLng(0, 181)).toBe(false)
    expect(isValidLatLng(Number.NaN, 0)).toBe(false)
    expect(isValidLatLng("12", 77)).toBe(false)
  })

  it("keeps street plus locality from Google's address components", () => {
    const label = conciseAddress(
      [
        { long_name: "MG Road", types: ["route"] },
        { long_name: "Shivajinagar", types: ["sublocality_level_1"] },
        { long_name: "Bengaluru", types: ["locality", "administrative_area_level_2"] },
        { long_name: "Karnataka", types: ["administrative_area_level_1"] },
        { long_name: "India", types: ["country"] },
      ],
      "MG Road, Shivajinagar, Bengaluru, Karnataka 560001, India",
    )
    expect(label).toBe("MG Road, Bengaluru")
  })

  it("falls back to the formatted address when components are unusable", () => {
    expect(conciseAddress(null, "Somewhere, India")).toBe("Somewhere, India")
    expect(conciseAddress([], null)).toBeNull()
  })
})

describe("resolveSuggestion", () => {
  function fakeGoogle(coords = { lat: 12.9788, lng: 77.5996 }) {
    const place = {
      id: "place-1",
      displayName: "Chinnaswamy Stadium",
      formattedAddress: "MG Road, Shivajinagar, Bengaluru, Karnataka 560001, India",
      location: { lat: () => coords.lat, lng: () => coords.lng },
      fetchFields: vi.fn().mockResolvedValue({ place: {} }),
    }
    return { place, prediction: { toPlace: () => place } }
  }

  it("returns the exact coordinates and address of a selected suggestion", async () => {
    const { place, prediction } = fakeGoogle()
    const suggestion: PlaceSuggestion = {
      placeId: "place-1",
      label: "Chinnaswamy Stadium",
      mainText: "Chinnaswamy Stadium",
      secondaryText: "",
      source: "autocomplete",
      raw: prediction,
    }
    const places = { } as unknown as typeof google.maps.places
    const geocoder = { geocode: vi.fn() } as unknown as google.maps.Geocoder

    const result = await resolveSuggestion(suggestion, { places, geocoder })

    expect(place.fetchFields).toHaveBeenCalledWith({
      fields: ["location", "formattedAddress", "displayName"],
    })
    expect(result).toEqual({
      lat: 12.9788,
      lng: 77.5996,
      label: "Chinnaswamy Stadium",
      placeId: "place-1",
    })
  })

  it("falls back to a Place ID geocode when the Place object cannot be loaded", async () => {
    const malformed = {
      toPlace: () => ({ fetchFields: () => Promise.reject(new Error("boom")) }),
    }
    const suggestion: PlaceSuggestion = {
      placeId: "legacy-1",
      label: "MG Road, Bengaluru",
      mainText: "MG Road",
      secondaryText: "Bengaluru",
      source: "autocomplete",
      raw: malformed,
    }
    const geocoder = {
      geocode: (_request: unknown, callback: (results: unknown[], status: string) => void) => {
        callback(
          [
            {
              formatted_address: "MG Road, Bengaluru",
              address_components: [{ long_name: "MG Road", types: ["route"] }],
              geometry: { location: { lat: () => 12.9753, lng: () => 77.6066 } },
            },
          ],
          "OK",
        )
      },
    } as unknown as google.maps.Geocoder

    const result = await resolveSuggestion(suggestion, {
      places: {} as unknown as typeof google.maps.places,
      geocoder,
    })

    expect(result).toEqual({ lat: 12.9753, lng: 77.6066, label: "MG Road", placeId: "legacy-1" })
  })

  it("returns null instead of 0,0 when Google has no location", async () => {
    const suggestion: PlaceSuggestion = {
      placeId: "none",
      label: "Nothing",
      mainText: "Nothing",
      secondaryText: "",
      source: "legacy",
      raw: {},
    }
    const geocoder = {
      geocode: (_request: unknown, callback: (results: unknown[], status: string) => void) => callback([], "ZERO_RESULTS"),
    } as unknown as google.maps.Geocoder

    expect(
      await resolveSuggestion(suggestion, { places: {} as unknown as typeof google.maps.places, geocoder }),
    ).toBeNull()
  })
})

describe("fetchSuggestions", () => {
  function fakePlaces(handler: () => Promise<unknown>) {
    return {
      AutocompleteSuggestion: { fetchAutocompleteSuggestions: vi.fn(handler) },
      AutocompleteSessionToken: class {},
    } as unknown as typeof google.maps.places
  }

  it("does not call Google for queries shorter than the minimum", async () => {
    const places = fakePlaces(() => Promise.resolve({ suggestions: [] }))
    expect(await fetchSuggestions(places, " ab ")).toEqual([])
    expect(places.AutocompleteSuggestion.fetchAutocompleteSuggestions).not.toHaveBeenCalled()
  })

  it("passes the viewport bias and session token, then normalises the response", async () => {
    const places = fakePlaces(() => Promise.resolve({ suggestions: [newSuggestion("p1", "Hall", "Bengaluru")] }))
    const token = new places.AutocompleteSessionToken()

    const results = await fetchSuggestions(places, "  hall  ", {
      center: { lat: 12.97, lng: 77.59 },
      sessionToken: token,
    })

    expect(places.AutocompleteSuggestion.fetchAutocompleteSuggestions).toHaveBeenCalledWith(
      expect.objectContaining({
        input: "hall",
        sessionToken: token,
        locationBias: { center: { lat: 12.97, lng: 77.59 }, radius: expect.any(Number) },
      }),
    )
    expect(results[0].label).toBe("Hall, Bengaluru")
  })

  it("falls back to the legacy AutocompleteService when the new API is missing", async () => {
    const service = {
      getPlacePredictions: vi.fn((_request: unknown, callback: (predictions: unknown[]) => void) => {
        callback([legacySuggestion("p9", "Old Hall", "Mysuru")])
      }),
    }
    const places = {
      AutocompleteService: function AutocompleteService() {
        return service
      },
      AutocompleteSessionToken: class {},
    } as unknown as typeof google.maps.places

    const results = await fetchSuggestions(places, "old hall")
    expect(results[0]).toMatchObject({ placeId: "p9", source: "legacy" })
  })
})

describe("geocoding", () => {
  it("resolves an empty result on non-OK status instead of hanging", async () => {
    const geocoder = {
      geocode: (_request: unknown, callback: (results: unknown[], status: string) => void) => callback([], "OVER_QUERY_LIMIT"),
    } as unknown as google.maps.Geocoder

    await expect(geocode(geocoder, { location: { lat: 1, lng: 2 } })).resolves.toEqual([])
  })

  it("reverse geocodes a pinned point to a concise address", async () => {
    const geocoder = {
      geocode: (_request: unknown, callback: (results: unknown[], status: string) => void) => {
        callback(
          [
            {
              formatted_address: "12, MG Road, Bengaluru, Karnataka 560001, India",
              address_components: [
                { long_name: "MG Road", types: ["route"] },
                { long_name: "Bengaluru", types: ["locality"] },
              ],
            },
          ],
          "OK",
        )
      },
    } as unknown as google.maps.Geocoder

    await expect(reverseGeocode(geocoder, 12.97, 77.59)).resolves.toBe("MG Road, Bengaluru")
  })

  it("returns null for invalid coordinates without calling Google", async () => {
    const geocoder = { geocode: vi.fn() } as unknown as google.maps.Geocoder
    await expect(reverseGeocode(geocoder, 120, 200)).resolves.toBeNull()
    expect(geocoder.geocode).not.toHaveBeenCalled()
  })
})

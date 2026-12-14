import { beforeEach, describe, expect, it, vi } from "vitest"

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock("../supabase", () => ({ supabase: { functions: { invoke } } }))

import { reverseGeocode, searchPlaces } from "./geocode"

describe("searchPlaces", () => {
  beforeEach(() => {
    invoke.mockReset()
  })

  it("skips the network call for queries shorter than three characters", async () => {
    expect(await searchPlaces("  ab ")).toEqual([])
    expect(invoke).not.toHaveBeenCalled()
  })

  it("calls the geocode function with the trimmed query", async () => {
    invoke.mockResolvedValue({ data: { results: [] }, error: null })
    await searchPlaces("  MG Road ")
    expect(invoke).toHaveBeenCalledWith("geocode", {
      body: { action: "search", q: "MG Road" },
      signal: expect.any(AbortSignal),
    })
  })

  it("maps the function response into place results", async () => {
    invoke.mockResolvedValue({
      data: {
        results: [
          { label: "MG Road, Bengaluru", lat: 12.9716, lng: 77.5946 },
          { label: "MG Road, Pune", lat: 18.5158, lng: 73.8935 },
        ],
      },
      error: null,
    })
    expect(await searchPlaces("MG Road")).toEqual([
      { label: "MG Road, Bengaluru", lat: 12.9716, lng: 77.5946 },
      { label: "MG Road, Pune", lat: 18.5158, lng: 73.8935 },
    ])
  })

  it("drops malformed entries and caps the list at five", async () => {
    invoke.mockResolvedValue({
      data: {
        results: [
          { label: "One", lat: 12.9, lng: 77.5 },
          { label: "", lat: 12.9, lng: 77.5 },
          { label: "Bad lat", lat: "oops", lng: 77.5 },
          { label: "Out of range", lat: 200, lng: 77.5 },
          { label: "Two", lat: 12.91, lng: 77.51 },
          { label: "Three", lat: 12.92, lng: 77.52 },
          { label: "Four", lat: 12.93, lng: 77.53 },
          { label: "Five", lat: 12.94, lng: 77.54 },
          { label: "Six", lat: 12.95, lng: 77.55 },
        ],
      },
      error: null,
    })
    const results = await searchPlaces("MG Road")
    expect(results.map((r) => r.label)).toEqual(["One", "Two", "Three", "Four", "Five"])
  })

  it("returns an empty list when the function reports an error", async () => {
    invoke.mockResolvedValue({ data: null, error: new Error("429") })
    expect(await searchPlaces("MG Road")).toEqual([])
  })

  it("returns an empty list when the request throws", async () => {
    invoke.mockRejectedValue(new Error("network down"))
    expect(await searchPlaces("MG Road")).toEqual([])
  })

  it("ignores an unexpected payload shape", async () => {
    invoke.mockResolvedValue({ data: { results: "nope" }, error: null })
    expect(await searchPlaces("MG Road")).toEqual([])
    invoke.mockResolvedValue({ data: null, error: null })
    expect(await searchPlaces("MG Road")).toEqual([])
  })
})

describe("reverseGeocode", () => {
  beforeEach(() => {
    invoke.mockReset()
  })

  it("returns the label from the geocode function", async () => {
    invoke.mockResolvedValue({ data: { label: "  MG Road, Bengaluru " }, error: null })
    expect(await reverseGeocode(12.9716, 77.5946)).toBe("MG Road, Bengaluru")
    expect(invoke).toHaveBeenCalledWith("geocode", {
      body: { action: "reverse", lat: 12.9716, lng: 77.5946 },
      signal: expect.any(AbortSignal),
    })
  })

  it("returns null for a missing or blank label", async () => {
    invoke.mockResolvedValue({ data: { label: null }, error: null })
    expect(await reverseGeocode(12.9716, 77.5946)).toBeNull()
    invoke.mockResolvedValue({ data: { label: "   " }, error: null })
    expect(await reverseGeocode(12.9716, 77.5946)).toBeNull()
  })

  it("returns null when the lookup fails", async () => {
    invoke.mockResolvedValue({ data: null, error: new Error("500") })
    expect(await reverseGeocode(12.9716, 77.5946)).toBeNull()
    invoke.mockRejectedValue(new Error("offline"))
    expect(await reverseGeocode(12.9716, 77.5946)).toBeNull()
  })

  it("does not call the function with invalid coordinates", async () => {
    expect(await reverseGeocode(Number.NaN, 77.5946)).toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })
})

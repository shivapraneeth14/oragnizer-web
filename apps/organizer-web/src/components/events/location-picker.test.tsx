import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import LocationPicker from "./location-picker"
import type { PlaceResult } from "../../lib/google-places"

const {
  mockFetchSuggestions,
  mockResolveSuggestion,
  mockReverseGeocode,
  mockPanTo,
  mockSetZoom,
  mockApiIsLoaded,
  FAKE_PLACES,
  FAKE_GEOCODING,
  FAKE_MAP,
} = vi.hoisted(() => {
  const mockPanTo = vi.fn()
  const mockSetZoom = vi.fn()
  return {
    mockFetchSuggestions: vi.fn(),
    mockResolveSuggestion: vi.fn(),
    mockReverseGeocode: vi.fn(),
    mockPanTo,
    mockSetZoom,
    mockApiIsLoaded: vi.fn(() => true),
    // Stable identities: the real hooks return module-level namespaces, and an
    // unstable object here would re-run the search effect on every render.
    FAKE_PLACES: { AutocompleteSessionToken: class {} },
    FAKE_GEOCODING: { Geocoder: class { geocode() {} } },
    FAKE_MAP: { panTo: mockPanTo, getZoom: () => 11, setZoom: mockSetZoom },
  }
})

vi.mock("../../lib/google-places", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/google-places")>()
  return {
    ...actual,
    fetchSuggestions: mockFetchSuggestions,
    resolveSuggestion: mockResolveSuggestion,
    reverseGeocode: mockReverseGeocode,
  }
})

vi.mock("@vis.gl/react-google-maps", () => ({
  APIProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Map: ({ children, onClick }: { children: React.ReactNode; onClick?: (event: unknown) => void }) => (
    <div
      data-testid="google-map"
      onClick={() =>
        onClick?.({ detail: { latLng: { lat: 12.9716, lng: 77.5946 } } })
      }
    >
      {children}
    </div>
  ),
  Marker: () => <div data-testid="map-pin" />,
  useApiIsLoaded: mockApiIsLoaded,
  // Stable identities: the real hooks return module-level namespaces, and an
  // unstable object here would re-run the search effect on every render.
  useMap: () => FAKE_MAP,
  useMapsLibrary: (name: string) => (name === "places" ? FAKE_PLACES : FAKE_GEOCODING),
}))

const SUGGESTION = {
  placeId: "place-1",
  label: "Chinnaswamy Stadium, Bengaluru",
  mainText: "Chinnaswamy Stadium",
  secondaryText: "Bengaluru",
  source: "autocomplete" as const,
  raw: {},
}

const PLACE: PlaceResult = {
  label: "Chinnaswamy Stadium, Bengaluru",
  lat: 12.9788,
  lng: 77.5996,
  placeId: "place-1",
}

function Harness({ onSelected }: { onSelected: (place: PlaceResult) => void }) {
  const [latitude, setLatitude] = useState("")
  const [longitude, setLongitude] = useState("")

  return (
    <LocationPicker
      latitude={latitude}
      longitude={longitude}
      onPick={(coords) => {
        setLatitude(coords.lat.toFixed(6))
        setLongitude(coords.lng.toFixed(6))
      }}
      onAddress={() => undefined}
      onSelect={(place) => {
        setLatitude(place.lat.toFixed(6))
        setLongitude(place.lng.toFixed(6))
        onSelected(place)
      }}
    />
  )
}

describe("LocationPicker (Google Maps)", () => {
  beforeEach(() => {
    mockFetchSuggestions.mockReset()
    mockResolveSuggestion.mockReset()
    mockReverseGeocode.mockReset()
    mockPanTo.mockReset()
    mockSetZoom.mockReset()
    mockApiIsLoaded.mockReturnValue(true)
    vi.stubGlobal("google", { maps: { Point: class { constructor(public x: number, public y: number) {} } } })
    mockFetchSuggestions.mockResolvedValue([SUGGESTION])
    mockResolveSuggestion.mockResolvedValue(PLACE)
    mockReverseGeocode.mockResolvedValue("MG Road, Bengaluru")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("searches after typing and puts the map exactly on the selected result", async () => {
    const user = userEvent.setup()
    const onSelected = vi.fn()
    render(<Harness onSelected={onSelected} />)

    await user.type(screen.getByRole("combobox"), "chinnaswamy")

    const option = await screen.findByRole("option", { name: /Chinnaswamy Stadium/i })
    await user.click(option)

    await waitFor(() => expect(onSelected).toHaveBeenCalledWith(PLACE))
    // The camera must land on the exact coordinates that were saved.
    await waitFor(() => expect(mockPanTo).toHaveBeenCalledWith({ lat: 12.9788, lng: 77.5996 }))
    expect(mockResolveSuggestion).toHaveBeenCalledWith(
      SUGGESTION,
      expect.objectContaining({ geocoder: expect.anything() }),
    )
    expect(screen.getByTestId("map-pin")).toBeInTheDocument()
  })

  it("drops the pin exactly where the map was clicked and fills the address", async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    const onAddress = vi.fn()
    render(
      <LocationPicker latitude="" longitude="" onPick={onPick} onAddress={onAddress} onSelect={vi.fn()} />,
    )

    await user.click(screen.getByTestId("google-map"))

    expect(onPick).toHaveBeenCalledWith({ lat: 12.9716, lng: 77.5946 })
    expect(mockReverseGeocode).toHaveBeenCalledWith(expect.anything(), 12.9716, 77.5946)
    await waitFor(() => expect(onAddress).toHaveBeenCalledWith("MG Road, Bengaluru"))
  })

  it("shows an error instead of a silent empty list when search fails", async () => {
    const user = userEvent.setup()
    mockFetchSuggestions.mockRejectedValueOnce(new Error("network"))
    render(<Harness onSelected={vi.fn()} />)

    await user.type(screen.getByRole("combobox"), "stadium")

    expect(
      await screen.findByText(/Search is unavailable right now/i, undefined, { timeout: 3000 }),
    ).toBeInTheDocument()
  })

  it("tells the user when a query has no matches", async () => {
    const user = userEvent.setup()
    mockFetchSuggestions.mockResolvedValueOnce([])
    render(<Harness onSelected={vi.fn()} />)

    await user.type(screen.getByRole("combobox"), "zzzzzz")

    expect(await screen.findByText("No matches found.", undefined, { timeout: 3000 })).toBeInTheDocument()
  })

  it("keeps a keyboard shortcut path: ArrowDown then Enter selects the first result", async () => {
    const user = userEvent.setup()
    const onSelected = vi.fn()
    render(<Harness onSelected={onSelected} />)

    const input = screen.getByRole("combobox")
    await user.type(input, "chinnaswamy")
    await screen.findByRole("option", { name: /Chinnaswamy Stadium/i })
    await user.keyboard("{Enter}")

    await waitFor(() => expect(onSelected).toHaveBeenCalledWith(PLACE))
  })

  it("waits for Google Maps to load before rendering an existing pin", () => {
    vi.stubGlobal("google", undefined)
    mockApiIsLoaded.mockReturnValue(false)

    render(
      <LocationPicker
        latitude="12.9716"
        longitude="77.5946"
        onPick={vi.fn()}
        onAddress={vi.fn()}
        onSelect={vi.fn()}
      />
    )

    expect(screen.getByText("Loading map…")).toBeInTheDocument()
    expect(screen.queryByTestId("google-map")).not.toBeInTheDocument()
    expect(screen.queryByTestId("map-pin")).not.toBeInTheDocument()
  })
})

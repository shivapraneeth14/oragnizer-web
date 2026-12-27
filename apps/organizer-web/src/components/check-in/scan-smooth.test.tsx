import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cameraHelp, cameraProblem } from "./camera-error"
import ScanModal from "./scan-modal"
import ScanResultOverlay, { type ScanResult } from "./scan-result"

const h = vi.hoisted(() => ({
  cameras: [] as { id: string; label: string }[],
  tried: [] as unknown[],
  active: 0,
  maxActive: 0,
  stopDelay: 0,
  fail: (_camera: unknown): string | null => null,
  decode: (_code: string) => {},
}))

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class {
    static getCameras = vi.fn(async () => h.cameras)
    on = false
    start = vi.fn(async (camera: unknown, _config: unknown, onDecode: (code: string) => void) => {
      h.tried.push(camera)
      const error = h.fail(camera)
      if (error) throw error
      this.on = true
      h.active += 1
      h.maxActive = Math.max(h.maxActive, h.active)
      h.decode = onDecode
    })
    stop = vi.fn(async () => {
      if (!this.on) throw "Cannot stop, scanner is not running or paused."
      await new Promise((resolve) => setTimeout(resolve, h.stopDelay))
      this.on = false
      h.active -= 1
    })
    clear = vi.fn()
  },
}))

const ready = () => screen.findByText(/Point camera at/)
const guest: ScanResult = { success: true, message: "Welcome", attendee_name: "Sample Guest" }

beforeEach(async () => {
  // Cameras of the test before are released a moment after it ends.
  await new Promise((resolve) => setTimeout(resolve, 50))
  h.cameras = [
    { id: "front", label: "Front camera" },
    { id: "back", label: "Back camera" },
  ]
  h.tried = []
  h.active = 0
  h.maxActive = 0
  h.stopDelay = 0
  h.fail = () => null
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("scanning", () => {
  it("keeps the camera on for the next ticket, and counts a held ticket once", async () => {
    let answer = () => {}
    const onScan = vi.fn(() => new Promise<void>((resolve) => { answer = resolve }))
    render(<ScanModal open onClose={vi.fn()} onScan={onScan} />)
    await ready()

    act(() => { h.decode("A"); h.decode("A"); h.decode("B") })
    expect(onScan.mock.calls).toEqual([["A"]])
    expect(screen.getByText("Checking ticket…")).toBeInTheDocument()

    await act(async () => answer())
    expect(screen.queryByText("Checking ticket…")).toBeNull()
    act(() => h.decode("A"))
    expect(onScan).toHaveBeenCalledTimes(1)
    act(() => h.decode("B"))
    expect(onScan).toHaveBeenLastCalledWith("B")
    await act(async () => answer())
    expect(h.active).toBe(1)
    expect(h.tried).toHaveLength(1)
  })

  it("accepts the same ticket again after it was away, or when the server gave no answer", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000)
    const onScan = vi.fn(async () => {})
    const { rerender } = render(<ScanModal open onClose={vi.fn()} onScan={onScan} />)
    await ready()
    await act(async () => h.decode("A"))
    now.mockReturnValue(13_100)
    await act(async () => h.decode("A"))
    expect(onScan).toHaveBeenCalledTimes(2)

    rerender(<ScanModal open onClose={vi.fn()} onScan={onScan} result={{ success: false, message: "Connection error", retry: true }} />)
    await act(async () => h.decode("A"))
    expect(onScan).toHaveBeenCalledTimes(3)
  })

  it("shows the result inside the window, over the running camera", async () => {
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} result={guest} />)
    await ready()
    expect(screen.getByText("Sample Guest")).toBeInTheDocument()
    expect(h.active).toBe(1)
  })
})

describe("opening the camera", () => {
  it("asks for the back camera first and opens it only once", async () => {
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await ready()
    expect(h.tried).toEqual([{ facingMode: "environment" }])
  })

  it("tries the other cameras, back before front, when the first one fails", async () => {
    h.fail = (camera) => (camera === "front" ? null : "NotReadableError: Could not start video source")
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await ready()
    expect(h.tried).toEqual([{ facingMode: "environment" }, "back", "front"])
  })

  it("says that the camera is in use when every camera fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.fail = () => "NotReadableError: Could not start video source"
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    expect(await screen.findByText("The camera is in use")).toBeInTheDocument()
  })

  it("goes from typing back to the camera, and never opens two at once", async () => {
    h.stopDelay = 30
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await ready()
    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByRole("button", { name: "Type code" }))
      fireEvent.click(screen.getByRole("button", { name: "Camera" }))
    }
    await ready()
    await waitFor(() => expect(h.active).toBe(1))
    expect(h.maxActive).toBe(1)
  })

  it("stops in the background and starts again on return", async () => {
    let state = "visible"
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state as DocumentVisibilityState)
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await ready()
    state = "hidden"
    fireEvent(document, new Event("visibilitychange"))
    await waitFor(() => expect(h.active).toBe(0))
    state = "visible"
    fireEvent(document, new Event("visibilitychange"))
    await ready()
    expect(h.active).toBe(1)
  })

  it("starts by itself once the camera is allowed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const status = Object.assign(new EventTarget(), { state: "denied" })
    Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => status } })
    h.fail = () => "NotAllowedError: Permission denied"
    render(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await screen.findByText("The camera is blocked")
    await act(async () => {})
    h.fail = () => null
    status.state = "granted"
    act(() => { status.dispatchEvent(new Event("change")) })
    await ready()
    Reflect.deleteProperty(navigator, "permissions")
  })
})

describe("the message", () => {
  it("closes after 2 seconds even while the page re-renders", () => {
    vi.useFakeTimers()
    const first = vi.fn()
    const later = vi.fn()
    const { rerender } = render(<ScanResultOverlay result={guest} onDismiss={first} />)
    act(() => { vi.advanceTimersByTime(1500) })
    rerender(<ScanResultOverlay result={guest} onDismiss={later} />)
    act(() => { vi.advanceTimersByTime(499) })
    expect(later).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(later).toHaveBeenCalledTimes(1)
  })

  it("closes with the cross and with a tap", () => {
    const onDismiss = vi.fn()
    render(<ScanResultOverlay result={guest} onDismiss={onDismiss} />)
    fireEvent.click(screen.getByText("Sample Guest"))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "Close message" }))
    expect(onDismiss.mock.calls.length).toBeGreaterThan(1)
  })
})

describe("camera problems", () => {
  it.each([
    ["Error getting userMedia, error = NotAllowedError: Permission denied", "blocked"],
    ["NotReadableError: Could not start video source", "busy"],
    ["NotFoundError: Requested device not found", "missing"],
    ["Camera streaming not supported", "other"],
  ])("%s", (text, kind) => expect(cameraProblem(text)).toBe(kind))

  it("gives iPhone its own steps", () => {
    const safari = cameraHelp("blocked", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Safari")
    expect(safari.steps?.[1]).toBe("Tap Website Settings, then Camera")
    const chrome = cameraHelp("blocked", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) CriOS/140 Safari")
    expect(chrome.steps?.[2]).toBe("Turn on Camera")
  })
})

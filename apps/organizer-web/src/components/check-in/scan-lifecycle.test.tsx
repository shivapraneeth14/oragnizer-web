import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, waitFor } from "@testing-library/react"
import ScanModal from "./scan-modal"

const h = vi.hoisted(() => ({
  instances: [] as unknown[],
  state: {
    startCalls: 0,
    stopCalls: 0,
    clearCalls: 0,
    startImpl: () => Promise.resolve(),
  },
}))

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class {
    static getCameras = vi.fn().mockResolvedValue([{ id: "cam-1", label: "Camera 1" }])
    constructor() {
      h.instances.push(this)
    }
    start = vi.fn(async () => {
      h.state.startCalls += 1
      await h.state.startImpl()
    })
    stop = vi.fn(async () => {
      h.state.stopCalls += 1
    })
    clear = vi.fn(() => {
      h.state.clearCalls += 1
    })
  },
}))

const props = { onClose: vi.fn(), onScan: vi.fn() }

describe("ScanModal camera lifecycle", () => {
  beforeEach(() => {
    h.instances.length = 0
    h.state.startCalls = 0
    h.state.stopCalls = 0
    h.state.clearCalls = 0
    h.state.startImpl = () => Promise.resolve()
  })

  it("stops the scanner when the modal is closed", async () => {
    const { rerender } = render(<ScanModal open {...props} />)
    await waitFor(() => expect(h.state.startCalls).toBe(1))

    rerender(<ScanModal open={false} {...props} />)
    await waitFor(() => expect(h.state.stopCalls).toBeGreaterThan(0))
  })

  it("stops the scanner when unmounted while open", async () => {
    const { unmount } = render(<ScanModal open {...props} />)
    await waitFor(() => expect(h.state.startCalls).toBe(1))

    unmount()
    await waitFor(() => expect(h.state.stopCalls).toBeGreaterThan(0))
  })

  it("releases the camera when closed while it is still starting", async () => {
    let resolveStart: () => void = () => {}
    h.state.startImpl = () => new Promise<void>((resolve) => { resolveStart = resolve })

    const { rerender } = render(<ScanModal open {...props} />)
    await waitFor(() => expect(h.state.startCalls).toBe(1))

    rerender(<ScanModal open={false} {...props} />)
    resolveStart()

    // One stop for the close, one for the in-flight start that finished late.
    await waitFor(() => expect(h.state.stopCalls).toBeGreaterThanOrEqual(2))
  })

  it("does not start a second scanner on re-render while one is running", async () => {
    const { rerender } = render(<ScanModal open {...props} />)
    await waitFor(() => expect(h.state.startCalls).toBe(1))

    // A new callback identity must not restart the camera.
    rerender(<ScanModal open onClose={vi.fn()} onScan={vi.fn()} />)
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(h.state.startCalls).toBe(1)
  })

  it("falls back to manual entry when the camera cannot start", async () => {
    h.state.startImpl = () => Promise.reject(new Error("Camera Permission denied"))

    const { findByText } = render(<ScanModal open {...props} />)
    const manual = await findByText(/Enter the QR code value manually/i)

    expect(manual).toBeTruthy()
    await waitFor(() => expect(h.state.stopCalls).toBeGreaterThan(0))
  })
})

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import ScanModal from "./scan-modal"

const mockStart = vi.fn().mockResolvedValue(undefined)
const mockStop = vi.fn().mockResolvedValue(undefined)

// Mock html5-qrcode
vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class {
    static getCameras = vi.fn().mockResolvedValue([{ id: "cam-1", label: "Camera 1" }])
    start = mockStart
    stop = mockStop
    clear = vi.fn()
  },
}))

describe("CheckIn (Attendee Verification & Ticket Check-In)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("ScanModal provides manual entry fallback when camera access fails", async () => {
    const user = userEvent.setup()
    const mockOnScan = vi.fn()
    const mockOnClose = vi.fn()

    // Mock start to fail with Camera Permission error
    mockStart.mockRejectedValueOnce(new Error("Camera Permission denied"))

    render(
      <ScanModal
        open={true}
        onClose={mockOnClose}
        onScan={mockOnScan}
      />
    )

    // The reason stays visible, and typing is one tap away.
    expect(await screen.findByText("The camera is blocked")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Type code" }))

    // Enter manual code
    const input = screen.getByPlaceholderText(/QR code value\.\.\./i)
    await user.type(input, "QR_TOKEN_MANUAL_456")

    const submitBtn = screen.getByRole("button", { name: /Check In/i })
    await user.click(submitBtn)

    expect(mockOnScan).toHaveBeenCalledWith("QR_TOKEN_MANUAL_456")
    // The window stays open for the next code.
    expect(mockOnClose).not.toHaveBeenCalled()
  })
})

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import RestrictedCheckIn from "./restricted-check-in"

const h = vi.hoisted(() => {
  class MockAccessApiError extends Error {
    status: number
    constructor(message: string, status: number) {
      super(message)
      this.status = status
    }
  }
  return {
    MockAccessApiError,
    mockEvents: vi.fn(),
    mockRecords: vi.fn(),
    mockLookup: vi.fn(),
  }
})
const { MockAccessApiError, mockEvents, mockRecords, mockLookup } = h

vi.mock("../../lib/access-api", () => ({
  AccessApiError: h.MockAccessApiError,
  fetchCheckInEvents: (...args: unknown[]) => h.mockEvents(...args),
  fetchCheckInRecords: (...args: unknown[]) => h.mockRecords(...args),
  lookupCheckInAttendees: (...args: unknown[]) => h.mockLookup(...args),
}))

vi.mock("../../supabase", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "tok" } } }),
    },
  },
}))

vi.mock("./scan-modal", () => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog">Scanner<button type="button" onClick={onClose}>Close scanner</button></div>
  ),
}))

describe("RestrictedCheckIn", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEvents.mockResolvedValue([
      {
        id: "e1", title: "New Year Party", start_date: new Date(Date.now() + 86400000).toISOString(),
        total: 10, checked_in: 4, can_scan: true, can_view: true,
      },
    ])
    mockRecords.mockResolvedValue([
      {
        id: "r1", attendee_name: "Ravi Kumar", event_title: "New Year Party",
        checked_in_at: new Date().toISOString(), status: "attended", event_id: "e1",
      },
    ])
    mockLookup.mockResolvedValue([])
  })

  it("shows the assigned event, stats, scan button and records for a granted scanner", async () => {
    render(<RestrictedCheckIn communityId="c1" canScan canView />)
    expect((await screen.findAllByText("New Year Party")).length).toBeGreaterThan(0)
    expect(screen.getByRole("button", { name: /Scan/i })).toBeEnabled()
    expect(screen.getByText("Total")).toBeInTheDocument()
    expect(await screen.findByText("Ravi Kumar")).toBeInTheDocument()
  })

  it("hides scan and records when only view permission exists", async () => {
    render(<RestrictedCheckIn communityId="c1" canScan={false} canView />)
    expect((await screen.findAllByText("New Year Party")).length).toBeGreaterThan(0)
    expect(screen.queryByRole("button", { name: /Scan/i })).not.toBeInTheDocument()
    expect(screen.queryByText("Manual Lookup")).not.toBeInTheDocument()
    expect(await screen.findByText("Ravi Kumar")).toBeInTheDocument()
  })

  it("opens the scan modal", async () => {
    const user = userEvent.setup()
    render(<RestrictedCheckIn communityId="c1" canScan canView />)
    const scanBtn = await screen.findByRole("button", { name: /Scan/i })
    await user.click(scanBtn)
    expect(screen.getByRole("dialog")).toHaveTextContent("Scanner")
  })

  it("shows an error with retry when events fail to load", async () => {
    const user = userEvent.setup()
    mockEvents.mockRejectedValueOnce(new MockAccessApiError("You don't have permission to do that.", 403))
    render(<RestrictedCheckIn communityId="c1" canScan canView />)
    expect(await screen.findByRole("alert")).toHaveTextContent("permission")
    mockEvents.mockResolvedValue([
      {
        id: "e1", title: "New Year Party", start_date: new Date(Date.now() + 86400000).toISOString(),
        total: 10, checked_in: 4, can_scan: true, can_view: true,
      },
    ])
    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect((await screen.findAllByText("New Year Party")).length).toBeGreaterThan(0)
  })
})

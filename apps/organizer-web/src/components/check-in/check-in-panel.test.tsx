import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import CheckInPanel from "./check-in-panel"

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
    mockSubmit: vi.fn(),
    mockDownload: vi.fn(),
  }
})
const { MockAccessApiError, mockEvents, mockRecords, mockLookup, mockSubmit, mockDownload } = h

vi.mock("../../lib/access-api", () => ({
  AccessApiError: h.MockAccessApiError,
  fetchCheckInEvents: (...args: unknown[]) => h.mockEvents(...args),
  fetchCheckInRecords: (...args: unknown[]) => h.mockRecords(...args),
  lookupCheckInAttendees: (...args: unknown[]) => h.mockLookup(...args),
  submitCheckIn: (...args: unknown[]) => h.mockSubmit(...args),
}))

vi.mock("../../lib/guest-list", () => ({ downloadGuestList: (...args: unknown[]) => h.mockDownload(...args) }))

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

describe("CheckInPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEvents.mockResolvedValue([
      {
        id: "e1", title: "New Year Party", start_date: new Date(Date.now() + 86400000).toISOString(),
        total: 10, checked_in: 4, can_scan: true, can_view: true,
      },
    ])
    mockRecords.mockResolvedValue({ total: 10, checked_in: 4, matches: 1, rows: [
      {
        id: "r1", attendee_name: "Ravi Kumar", event_title: "New Year Party",
        checked_in_at: new Date().toISOString(), status: "attended", event_id: "e1",
      },
    ] })
    mockLookup.mockResolvedValue({ rows: [], total: 0, checked_in: 0, matches: 0 })
  })

  it("shows the assigned event, stats, scan button and records for a granted scanner", async () => {
    render(<CheckInPanel communityId="c1" canScan canView />)
    expect((await screen.findAllByText("New Year Party")).length).toBeGreaterThan(0)
    expect(screen.getByRole("button", { name: /Scan/i })).toBeEnabled()
    expect(screen.getByText("Total")).toBeInTheDocument()
    expect(await screen.findByText("Ravi Kumar")).toBeInTheDocument()
  })

  it("hides scan and records when only view permission exists", async () => {
    render(<CheckInPanel communityId="c1" canScan={false} canView />)
    expect((await screen.findAllByText("New Year Party")).length).toBeGreaterThan(0)
    expect(screen.queryByRole("button", { name: /Scan/i })).not.toBeInTheDocument()
    expect(screen.queryByText("Manual Lookup")).not.toBeInTheDocument()
    expect(await screen.findByText("Ravi Kumar")).toBeInTheDocument()
  })

  it("opens the scan modal", async () => {
    const user = userEvent.setup()
    render(<CheckInPanel communityId="c1" canScan canView />)
    const scanBtn = await screen.findByRole("button", { name: /Scan/i })
    await user.click(scanBtn)
    expect(screen.getByRole("dialog")).toHaveTextContent("Scanner")
  })

  it("shows an error with retry when events fail to load", async () => {
    const user = userEvent.setup()
    mockEvents.mockRejectedValueOnce(new MockAccessApiError("You don't have permission to do that.", 403))
    render(<CheckInPanel communityId="c1" canScan canView />)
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

  const row = (id: string, name: string, status = "confirmed") => ({ id, attendee_name: name, event_title: "New Year Party", event_id: "e1", status, checked_in_at: null })

  it("checks a person in by booking id and shows what the server said", async () => {
    const user = userEvent.setup()
    mockLookup.mockResolvedValue({ rows: [row("r9", "Bob Taylor")], total: 10, checked_in: 4, matches: 1 })
    mockSubmit.mockResolvedValue({ success: false, code: "already_checked_in", message: "Already checked in at 7:02 pm" })
    render(<CheckInPanel communityId="c1" canScan canView />)
    await user.type(await screen.findByPlaceholderText(/name or booking ID/i), "Bob")
    await user.click(screen.getByRole("button", { name: "Search" }))
    await user.click(await screen.findByRole("button", { name: "Check In" }))
    expect(mockSubmit).toHaveBeenCalledWith("c1", { registrationId: "r9" }, undefined)
    expect(await screen.findByText(/Already checked in at 7:02 pm/)).toBeInTheDocument()
  })

  it("loads further pages of a long door list", async () => {
    const user = userEvent.setup()
    mockRecords.mockImplementation((_c: string, o: { offset: number }) => Promise.resolve(
      { total: 2, checked_in: 0, matches: 2, rows: [o.offset ? row("b", "Second Guest") : row("a", "First Guest")] }))
    render(<CheckInPanel communityId="c1" canScan={false} canView />)
    await user.click(await screen.findByRole("button", { name: "Load more (1 of 2)" }))
    expect(await screen.findByText("Second Guest")).toBeInTheDocument()
    expect(screen.getByText("First Guest")).toBeInTheDocument()
  })

  const event = (id: string, title: string, can_view = true) =>
    ({ id, title, start_date: new Date().toISOString(), total: 1, checked_in: 0, can_scan: true, can_view })

  it("downloads the guest list of the chosen event only", async () => {
    const user = userEvent.setup()
    mockEvents.mockResolvedValue([event("e1", "Party"), event("e2", "Concert")])
    render(<CheckInPanel communityId="c1" canScan canView />)
    const button = await screen.findByRole("button", { name: "Download guest list" })
    expect(button).toBeDisabled()
    await user.selectOptions(screen.getByLabelText("Event"), "e2")
    await user.click(button)
    expect(mockDownload).toHaveBeenCalledTimes(1)
    expect(mockDownload).toHaveBeenCalledWith("c1", expect.objectContaining({ id: "e2" }))
  })

  it("offers no guest list to people who may only scan", async () => {
    render(<CheckInPanel communityId="c1" canScan canView={false} />)
    await screen.findByRole("button", { name: /Scan/i })
    expect(screen.queryByRole("button", { name: "Download guest list" })).not.toBeInTheDocument()
  })

  it("does not offer it for an event whose check-ins may not be viewed, and shows a failure", async () => {
    const user = userEvent.setup()
    mockEvents.mockResolvedValue([event("e1", "Party", false), event("e2", "Concert")])
    mockDownload.mockRejectedValue(new Error("You don't have permission to do that."))
    render(<CheckInPanel communityId="c1" canScan canView />)
    await user.selectOptions(await screen.findByLabelText("Event"), "e1")
    expect(screen.getByRole("button", { name: "Download guest list" })).toBeDisabled()
    await user.selectOptions(screen.getByLabelText("Event"), "e2")
    await user.click(screen.getByRole("button", { name: "Download guest list" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("permission")
  })
})

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import AccessGrantForm from "./access-grant-form"
import type { EventSummary } from "../../lib/access"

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
    mockLookup: vi.fn(),
    mockGrant: vi.fn(),
    mockUpdate: vi.fn(),
  }
})
const { MockAccessApiError, mockLookup, mockGrant, mockUpdate } = h

vi.mock("../../lib/access-api", () => ({
  AccessApiError: h.MockAccessApiError,
  lookupAccessEmail: (...args: unknown[]) => h.mockLookup(...args),
  grantAccess: (...args: unknown[]) => h.mockGrant(...args),
  updateAccess: (...args: unknown[]) => h.mockUpdate(...args),
}))

const events: EventSummary[] = [
  { id: "e1", title: "New Year Party", start_date: "2026-12-31T18:00:00Z", end_date: "2027-01-01T02:00:00Z", status: "published" },
]

describe("AccessGrantForm", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLookup.mockResolvedValue({ found: false, is_owner: false })
    mockGrant.mockResolvedValue(undefined)
    mockUpdate.mockResolvedValue(undefined)
  })

  it("shows validation errors and does not submit when required fields are missing", async () => {
    const user = userEvent.setup()
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    await user.click(screen.getByRole("button", { name: "Add access" }))
    expect(await screen.findByText("Enter an email address.")).toBeInTheDocument()
    expect(screen.getByText("Select at least one permission.")).toBeInTheDocument()
    expect(mockGrant).not.toHaveBeenCalled()
  })

  it("shows pending state for an email without an account", async () => {
    const user = userEvent.setup()
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    await user.type(screen.getByLabelText(/Email address/i), "ravi@example.com")
    expect(await screen.findByText(/No account yet/i)).toBeInTheDocument()
    expect(screen.getAllByText(/Pending/i).length).toBeGreaterThan(0)
  })

  it("applies the Event scanner preset and submits event-scoped scan access", async () => {
    const user = userEvent.setup()
    mockLookup.mockResolvedValue({
      found: true,
      is_owner: false,
      user: { id: "u1", first_name: "Ravi", last_name: "Kumar", username: "ravi", avatar_url: null },
    })
    const onSaved = vi.fn()
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={onSaved} />,
    )
    await user.type(screen.getByLabelText(/Email address/i), "ravi@example.com")
    expect(await screen.findByText(/Account found/i)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Event scanner" }))
    await user.selectOptions(screen.getByLabelText(/^Event \*/i), "e1")
    await user.click(screen.getByRole("button", { name: "Add access" }))

    await waitFor(() => {
      expect(mockGrant).toHaveBeenCalledWith(expect.objectContaining({
        community_id: "c1",
        email: "ravi@example.com",
        scope: "event",
        event_id: "e1",
        permissions: ["check_in.scan"],
        auto_expire: true,
      }))
    })
    expect(onSaved).toHaveBeenCalled()
  })

  it("shows discussion moderation only after View events and submits both together", async () => {
    const user = userEvent.setup()
    mockGrant.mockResolvedValue(undefined)
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    await user.type(screen.getByLabelText(/Email address/i), "mod@example.com")
    expect(screen.queryByText("Discussion moderation")).not.toBeInTheDocument()

    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    expect(screen.getByText("Discussion moderation")).toBeInTheDocument()
    await user.click(screen.getByRole("checkbox", { name: /^Moderate discussions/ }))
    await user.click(screen.getByRole("button", { name: "Add access" }))

    await waitFor(() => {
      expect(mockGrant).toHaveBeenCalledWith(expect.objectContaining({
        permissions: ["events.view", "discussions.moderate"],
      }))
    })
  })

  it("hides discussion and clears it when View events is unticked", async () => {
    const user = userEvent.setup()
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    await user.click(screen.getByRole("checkbox", { name: /^Moderate discussions/ }))
    expect(screen.getByRole("checkbox", { name: /^Moderate discussions/ })).toBeChecked()

    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    expect(screen.queryByText("Discussion moderation")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Moderate discussions")).not.toBeInTheDocument()
  })

  it("never shows Issue refunds", () => {
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    expect(screen.queryByText(/Issue refunds/i)).not.toBeInTheDocument()
  })

  it("hides the Co-organizer preset for specific-event access", async () => {
    const user = userEvent.setup()
    render(
      <AccessGrantForm mode="create" communityId="c1" events={events} onClose={vi.fn()} onSaved={vi.fn()} />,
    )
    expect(screen.getByRole("button", { name: "Co-organizer" })).toBeInTheDocument()

    await user.click(screen.getByRole("radio", { name: /Specific event/ }))
    expect(screen.queryByRole("button", { name: "Co-organizer" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Event scanner" })).toBeInTheDocument()

    await user.click(screen.getByRole("radio", { name: /Whole community/ }))
    expect(screen.getByRole("button", { name: "Co-organizer" })).toBeInTheDocument()
  })

  it("shows server errors inside the form", async () => {
    const user = userEvent.setup()
    mockUpdate.mockRejectedValue(new MockAccessApiError("This email already has active access for this scope.", 409))
    render(
      <AccessGrantForm
        mode="edit"
        communityId="c1"
        events={events}
        grant={{
          id: "g1", community_id: "c1", event_id: null, email: "priya@example.com", user_id: "u2",
          permissions: ["events.view"], granted_by: "owner", created_at: "", updated_at: "",
          activated_at: null, revoked_at: null, revoked_by: null, expires_at: null,
          status: "active", profile: null, last_active_at: null,
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    )
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("already has active access")
  })
})

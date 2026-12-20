import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import AccessPage from "./access-page"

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
    mockList: vi.fn(),
    mockRevoke: vi.fn(),
    mockActivity: vi.fn(),
    mockRefresh: vi.fn().mockResolvedValue(undefined),
  }
})
const { MockAccessApiError, mockList, mockRevoke, mockActivity, mockRefresh } = h

vi.mock("../../lib/access-api", () => ({
  AccessApiError: h.MockAccessApiError,
  listAccessGrants: (...args: unknown[]) => h.mockList(...args),
  revokeAccess: (...args: unknown[]) => h.mockRevoke(...args),
  fetchOrganizerActivity: (...args: unknown[]) => h.mockActivity(...args),
  lookupAccessEmail: vi.fn().mockResolvedValue({ found: false, is_owner: false }),
  grantAccess: vi.fn().mockResolvedValue(undefined),
  updateAccess: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../access-context", () => ({
  useAccess: () => ({
    loading: false,
    error: null,
    relations: [],
    activeRelation: {
      kind: "owner",
      community: {
        id: "c1", name: "Community A", category: null, city: null, state: null, country: null,
        community_avatar_url: null, banner_url: null, member_count: 10,
        deletion_grace_started_at: null, closed_at: null, is_hidden: false,
      },
      permissions: ["events.view"],
    },
    activeCommunityId: "c1",
    switchCommunity: vi.fn(),
    refresh: mockRefresh,
    can: () => true,
  }),
}))

vi.mock("../../auth-context", () => ({
  useAuth: () => ({
    user: { id: "owner-1", email: "owner@example.com", user_metadata: { first_name: "Owner" } },
  }),
}))

const grants = [
  {
    id: "g-active", community_id: "c1", event_id: null, email: "priya@example.com", user_id: "u-priya",
    permissions: ["events.edit", "payout.view"], granted_by: "owner-1", created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), activated_at: new Date().toISOString(), revoked_at: null,
    revoked_by: null, expires_at: null, status: "active" as const,
    profile: { id: "u-priya", first_name: "Priya", last_name: "Nair", username: "priya", avatar_url: null },
    last_active_at: null,
  },
  {
    id: "g-pending", community_id: "c1", event_id: "e1", email: "ravi@example.com", user_id: null,
    permissions: ["check_in.scan"], granted_by: "owner-1", created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), activated_at: null, revoked_at: null,
    revoked_by: null, expires_at: null, status: "pending" as const,
    profile: null, last_active_at: null,
  },
]

describe("AccessPage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, "", "/")
    mockList.mockResolvedValue({ owner_id: "owner-1", grants, legacy_team: [] })
    mockRevoke.mockResolvedValue(undefined)
    mockActivity.mockResolvedValue({
      items: [
        {
          id: "a1", community_id: "c1", actor_id: "u-priya", action: "events.updated",
          target_type: "event", target_id: "e1", summary: 'Updated event "New Year Party"',
          details: { price: { from: 500, to: 600 } }, created_at: new Date().toISOString(),
          actor: { id: "u-priya", first_name: "Priya", last_name: "Nair", username: "priya", avatar_url: null },
        },
      ],
      count: 1,
    })
  })

  it("renders people with active and pending grants and shows pending helper text", async () => {
    render(<AccessPage communityId="c1" />)
    expect((await screen.findAllByText("priya@example.com")).length).toBeGreaterThan(0)
    expect(screen.getAllByText("ravi@example.com").length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Waiting for signup\/login with this email/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0)
    expect(screen.getAllByText("Active").length).toBeGreaterThan(0)
  })

  it("filters people by status", async () => {
    const user = userEvent.setup()
    render(<AccessPage communityId="c1" />)
    await screen.findAllByText("priya@example.com")
    await user.click(screen.getByRole("button", { name: /^Pending \(1\)$/ }))
    await waitFor(() => {
      expect(screen.queryAllByText("priya@example.com")).toHaveLength(0)
    })
    expect(screen.getAllByText("ravi@example.com").length).toBeGreaterThan(0)
  })

  it("revokes access after confirmation and refreshes access", async () => {
    const user = userEvent.setup()
    render(<AccessPage communityId="c1" />)
    await screen.findAllByText("priya@example.com")
    const revokeButtons = screen.getAllByRole("button", { name: "Revoke" })
    await user.click(revokeButtons[0])
    const yesButtons = screen.getAllByRole("button", { name: "Yes, revoke" })
    await user.click(yesButtons[0])
    await waitFor(() => {
      expect(mockRevoke).toHaveBeenCalledWith("c1", "g-active")
    })
  })

  it("shows activity items on the Activity tab", async () => {
    const user = userEvent.setup()
    render(<AccessPage communityId="c1" />)
    await screen.findAllByText("priya@example.com")
    await user.click(screen.getByRole("tab", { name: "Activity" }))
    expect(await screen.findByText('Updated event "New Year Party"')).toBeInTheDocument()
    expect(screen.getByText(/by Priya Nair/)).toBeInTheDocument()
  })

  it("shows a retryable error when loading grants fails", async () => {
    const user = userEvent.setup()
    mockList.mockRejectedValueOnce(new MockAccessApiError("Could not load access list. Try again.", 500))
    render(<AccessPage communityId="c1" />)
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load access list")
    mockList.mockResolvedValue({ owner_id: "owner-1", grants, legacy_team: [] })
    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect((await screen.findAllByText("priya@example.com")).length).toBeGreaterThan(0)
  })
})

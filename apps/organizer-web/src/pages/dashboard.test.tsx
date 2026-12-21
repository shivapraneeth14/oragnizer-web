import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Routes, Route } from "react-router-dom"

const h = vi.hoisted(() => ({
  auth: {
    user: { id: "user-1" },
    signOut: vi.fn(),
    loading: false,
    clearMessages: vi.fn(),
  },
  access: null as null | {
    loading: boolean
    error: string | null
    activeRelation: unknown
    can: () => boolean
    refresh: () => Promise<void>
  },
  events: {
    events: [],
    total: 0,
    loading: false,
    loadingMore: false,
    hasMore: false,
    error: null,
    refresh: vi.fn(),
    createEvent: vi.fn().mockResolvedValue(null),
    updateEvent: vi.fn().mockResolvedValue(null),
    fetchNextPage: vi.fn(),
  },
  overview: {
    upcomingEvents: [],
    upcomingCount: 0,
    upcomingLoading: false,
    upcomingError: null,
    activity: [],
    activityLoading: false,
    activityError: null,
    refresh: vi.fn(),
  },
}))

vi.mock("../auth-context", () => ({
  useAuth: () => h.auth,
}))

vi.mock("../access-context", () => ({
  useAccess: () => h.access,
}))

vi.mock("../hooks/use-events", () => ({
  useEvents: () => h.events,
  eventToForm: () => ({}),
}))

vi.mock("../hooks/use-dashboard-overview", () => ({
  useDashboardOverview: () => h.overview,
}))

vi.mock("../hooks/use-is-desktop", () => ({
  useIsDesktop: () => true,
}))

vi.mock("../components/access/community-switcher", () => ({
  default: () => null,
}))

vi.mock("../components/events/event-list", () => ({
  default: ({ onCreate }: { onCreate: () => void }) => (
    <button type="button" onClick={onCreate}>
      Open create event
    </button>
  ),
}))

vi.mock("../components/events/event-form", () => ({
  default: () => <div>Event Form Open</div>,
}))

import DashboardPage from "./dashboard"

const communityA = {
  id: "community-A",
  name: "Community A",
  category: null,
  city: null,
  state: null,
  country: null,
  community_avatar_url: null,
  banner_url: null,
  member_count: 5,
  deletion_grace_started_at: null,
  closed_at: null,
  is_hidden: false,
}

const communityB = { ...communityA, id: "community-B", name: "Community B" }

function relationFor(community: typeof communityA, permissions: string[] = []) {
  return { kind: "owner" as const, community, permissions }
}

function setAccess(activeRelation: unknown) {
  h.access = {
    loading: false,
    error: null,
    activeRelation,
    can: () => true,
    refresh: vi.fn().mockResolvedValue(undefined),
  }
}

function renderDashboard() {
  return render(
    <MemoryRouter initialEntries={["/dashboard/events"]}>
      <Routes>
        <Route path="/dashboard/*" element={<DashboardPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe("Dashboard event form lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setAccess(relationFor(communityA))
  })

  it("keeps the event form open when access is refreshed for the same community", async () => {
    const user = userEvent.setup()
    const { rerender } = renderDashboard()

    await user.click(screen.getByRole("button", { name: "Open create event" }))
    expect(await screen.findByText("Event Form Open")).toBeInTheDocument()

    // Simulate a background access refresh producing fresh objects with the
    // same community and data.
    setAccess(relationFor({ ...communityA }))
    rerender(
      <MemoryRouter initialEntries={["/dashboard/events"]}>
        <Routes>
          <Route path="/dashboard/*" element={<DashboardPage />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText("Event Form Open")).toBeInTheDocument())
  })

  it("closes the event form when the organizer switches community", async () => {
    const user = userEvent.setup()
    const { rerender } = renderDashboard()

    await user.click(screen.getByRole("button", { name: "Open create event" }))
    expect(await screen.findByText("Event Form Open")).toBeInTheDocument()

    setAccess(relationFor(communityB))
    rerender(
      <MemoryRouter initialEntries={["/dashboard/events"]}>
        <Routes>
          <Route path="/dashboard/*" element={<DashboardPage />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(screen.queryByText("Event Form Open")).not.toBeInTheDocument()
    })
  })
})

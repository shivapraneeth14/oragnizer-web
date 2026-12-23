import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, act } from "@testing-library/react"

const h = vi.hoisted(() => ({
  fetchAccessRelations: vi.fn(),
  channelOn: vi.fn(),
  channelSubscribe: vi.fn(),
  removeChannel: vi.fn(),
}))
const channelObj = {
  on: (...args: unknown[]) => {
    h.channelOn(...args)
    return channelObj
  },
  subscribe: (...args: unknown[]) => {
    h.channelSubscribe(...args)
    return channelObj
  },
}

vi.mock("./lib/access-api", () => ({
  AccessApiError: class AccessApiError extends Error {
    status: number
    constructor(message: string, status: number) {
      super(message)
      this.status = status
    }
  },
  fetchAccessRelations: (...args: unknown[]) => h.fetchAccessRelations(...args),
}))

vi.mock("./auth-context", () => ({
  useAuth: () => ({ user: { id: "user-1", email: "staff@example.com" } }),
}))

vi.mock("./supabase", () => ({
  supabase: {
    channel: () => channelObj,
    removeChannel: (...args: unknown[]) => h.removeChannel(...args),
  },
}))

import { AccessProvider, useAccess } from "./access-context"

const community = {
  id: "c1", name: "Community A", category: null, city: null, state: null, country: null,
  community_avatar_url: null, banner_url: null, member_count: 5,
  deletion_grace_started_at: null, closed_at: null, is_hidden: false,
}
const relation = {
  kind: "staff" as const,
  community,
  communityPermissions: ["events.view" as const],
  eventGrants: [],
  grantIds: ["g1"],
}

let lastActive: unknown = null
let activeIdentityChanges = 0

function Probe() {
  const { relations, activeRelation } = useAccess()
  if (lastActive !== null && lastActive !== activeRelation) activeIdentityChanges += 1
  lastActive = activeRelation
  return (
    <div>
      <output data-testid="relations">{relations.length}</output>
      <output data-testid="active">{activeRelation?.community.id ?? "none"}</output>
    </div>
  )
}

describe("AccessProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    lastActive = null
    activeIdentityChanges = 0
    h.fetchAccessRelations.mockResolvedValue([relation])
  })

  it("loads relations and subscribes to realtime access-changed signal", async () => {
    render(<AccessProvider><Probe /></AccessProvider>)
    await waitFor(() => expect(screen.getByTestId("relations")).toHaveTextContent("1"))
    expect(screen.getByTestId("active")).toHaveTextContent("c1")
    expect(h.channelOn).toHaveBeenCalledWith("broadcast", { event: "access-changed" }, expect.any(Function))
    expect(h.channelSubscribe).toHaveBeenCalled()
  })

  it("refreshes on clvo:access-changed and removes revoked access", async () => {
    render(<AccessProvider><Probe /></AccessProvider>)
    await waitFor(() => expect(screen.getByTestId("relations")).toHaveTextContent("1"))

    h.fetchAccessRelations.mockResolvedValue([])
    await act(async () => {
      window.dispatchEvent(new Event("clvo:access-changed"))
    })

    await waitFor(() => {
      expect(screen.getByTestId("relations")).toHaveTextContent("0")
      expect(screen.getByTestId("active")).toHaveTextContent("none")
    })
  })

  it("keeps the active relation reference stable when refreshed data is unchanged", async () => {
    render(<AccessProvider><Probe /></AccessProvider>)
    await waitFor(() => expect(screen.getByTestId("relations")).toHaveTextContent("1"))
    expect(activeIdentityChanges).toBe(0)

    // Freshly parsed objects, same values — as returned by every 30s poll.
    h.fetchAccessRelations.mockResolvedValue([JSON.parse(JSON.stringify(relation))])
    await act(async () => {
      window.dispatchEvent(new Event("clvo:access-changed"))
    })
    await waitFor(() => expect(h.fetchAccessRelations).toHaveBeenCalledTimes(2))

    expect(activeIdentityChanges).toBe(0)
    expect(screen.getByTestId("active")).toHaveTextContent("c1")
  })

  it("updates the active relation when permissions actually change", async () => {
    render(<AccessProvider><Probe /></AccessProvider>)
    await waitFor(() => expect(screen.getByTestId("relations")).toHaveTextContent("1"))

    h.fetchAccessRelations.mockResolvedValue([
      {
        ...relation,
        communityPermissions: ["events.view", "events.create"],
        grantIds: ["g1"],
      },
    ])
    await act(async () => {
      window.dispatchEvent(new Event("clvo:access-changed"))
    })

    await waitFor(() => expect(activeIdentityChanges).toBe(1))
  })
})

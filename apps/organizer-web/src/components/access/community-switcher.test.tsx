import { describe, it, expect, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import CommunitySwitcher from "./community-switcher"

const switchCommunity = vi.fn()

const communityA = {
  id: "c1", name: "Community A", category: null, city: null, state: null, country: null,
  community_avatar_url: null, banner_url: null, member_count: 5,
  deletion_grace_started_at: null, closed_at: null, is_hidden: false,
}
const communityB = { ...communityA, id: "c2", name: "Community B" }

const relations = [
  { kind: "owner" as const, community: communityA, permissions: [] },
  {
    kind: "staff" as const,
    community: communityB,
    communityPermissions: [],
    eventGrants: [{ grantId: "g1", event: { id: "e1", title: "New Year Party", start_date: null, end_date: null, status: "published" }, permissions: ["check_in.scan" as const] }],
    grantIds: ["g1"],
  },
]

vi.mock("../../access-context", () => ({
  useAccess: () => ({
    relations,
    activeRelation: relations[0],
    switchCommunity,
  }),
}))

describe("CommunitySwitcher", () => {
  it("lists every relation with role and scope and switches community", async () => {
    const user = userEvent.setup()
    const onBeforeSwitch = vi.fn()
    render(<CommunitySwitcher onBeforeSwitch={onBeforeSwitch} />)
    expect(screen.getByText("Community A")).toBeInTheDocument()
    expect(screen.getByText("Owner")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Community A/ }))
    expect(screen.getByText("Switch community")).toBeInTheDocument()
    expect(screen.getByText("Community B")).toBeInTheDocument()
    expect(screen.getByText(/Check-in staff · New Year Party/)).toBeInTheDocument()

    await user.click(screen.getByRole("menuitemradio", { name: /Community B/ }))
    expect(onBeforeSwitch).toHaveBeenCalled()
    expect(switchCommunity).toHaveBeenCalledWith("c2")
  })
})

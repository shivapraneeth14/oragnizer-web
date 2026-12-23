import { describe, it, expect } from "vitest"
import {
  EVENT_SCOPED_PERMISSIONS,
  PERMISSION_GROUPS,
  SENSITIVE_PERMISSIONS,
  firstAllowedSection,
  normalizePermissionSelection,
  relationCan,
  relationCanSeeSection,
  relationHasAnyPermission,
  type AccessRelation,
} from "./access"

const ownerRelation: AccessRelation = {
  kind: "owner",
  community: {
    id: "c1", name: "Owner Community", category: null, city: null, state: null, country: null,
    community_avatar_url: null, banner_url: null, member_count: 5,
    deletion_grace_started_at: null, closed_at: null, is_hidden: false,
  },
  permissions: ["events.view", "events.edit", "check_in.scan", "check_in.view", "payout.manage"],
}

const scannerRelation: AccessRelation = {
  kind: "staff",
  community: ownerRelation.community,
  communityPermissions: [],
  eventGrants: [
    {
      grantId: "g1",
      event: { id: "e1", title: "New Year Party", start_date: "2026-12-31T18:00:00Z", end_date: "2027-01-01T02:00:00Z", status: "published" },
      permissions: ["check_in.scan"],
    },
  ],
  grantIds: ["g1"],
}

const teamRelation: AccessRelation = {
  kind: "staff",
  community: ownerRelation.community,
  communityPermissions: ["events.view", "events.edit", "members.view"],
  eventGrants: [],
  grantIds: ["g2"],
}

describe("access permissions model", () => {
  it("exposes all permission groups and marks sensitive ones", () => {
    const allIds = PERMISSION_GROUPS.flatMap((g) => g.permissions.map((p) => p.id))
    expect(allIds).toContain("check_in.scan")
    // Confirming a payout is the owner's alone, so it cannot be granted.
    expect(allIds).not.toContain("payout.manage")
    expect(allIds).not.toContain("refunds.manage")
    expect(SENSITIVE_PERMISSIONS.has("payout.view")).toBe(true)
    expect(SENSITIVE_PERMISSIONS.has("community.edit")).toBe(true)
    expect(EVENT_SCOPED_PERMISSIONS.has("payout.view")).toBe(false)
  })

  it("normalizes retired permissions and enforces the discussion dependency", () => {
    expect(normalizePermissionSelection(["refunds.manage"])).toEqual([])
    expect(normalizePermissionSelection(["discussions.moderate"])).toEqual([
      "events.view",
      "discussions.moderate",
    ])
    expect(normalizePermissionSelection(["events.view", "discussions.moderate", "refunds.manage"])).toEqual([
      "events.view",
      "discussions.moderate",
    ])
  })

  it("owner always has every permission and every section", () => {
    expect(relationCan(ownerRelation, "payout.manage")).toBe(true)
    expect(relationCan(ownerRelation, "events.cancel")).toBe(true)
    expect(relationCanSeeSection(ownerRelation, "access")).toBe(true)
    expect(relationCanSeeSection(ownerRelation, "payout")).toBe(true)
  })

  it("event-scoped scanner can scan only the assigned event", () => {
    expect(relationCan(scannerRelation, "check_in.scan", "e1")).toBe(true)
    expect(relationCan(scannerRelation, "check_in.scan", "e2")).toBe(false)
    expect(relationCan(scannerRelation, "check_in.scan")).toBe(false)
    expect(relationCan(scannerRelation, "payout.view", "e1")).toBe(false)
    expect(relationHasAnyPermission(scannerRelation, "check_in.scan")).toBe(true)
    expect(relationHasAnyPermission(scannerRelation, "check_in.view")).toBe(false)
    expect(relationCanSeeSection(scannerRelation, "check-in")).toBe(true)
    expect(relationCanSeeSection(scannerRelation, "events")).toBe(false)
    expect(relationCanSeeSection(scannerRelation, "access")).toBe(false)
    expect(firstAllowedSection(scannerRelation)).toBe("check-in")
  })

  it("community team gets only the granted sections and first allowed section", () => {
    expect(relationCan(teamRelation, "events.edit")).toBe(true)
    expect(relationCan(teamRelation, "check_in.scan")).toBe(false)
    expect(relationCanSeeSection(teamRelation, "events")).toBe(true)
    expect(relationCanSeeSection(teamRelation, "members")).toBe(true)
    expect(relationCanSeeSection(teamRelation, "payout")).toBe(false)
    expect(relationCanSeeSection(teamRelation, "access")).toBe(false)
    expect(firstAllowedSection(teamRelation)).toBe("events")
  })

  it("non-owners never see owner-only access or dashboard", () => {
    expect(relationCanSeeSection(teamRelation, "access")).toBe(false)
    expect(relationCanSeeSection(teamRelation, "dashboard")).toBe(false)
  })
})

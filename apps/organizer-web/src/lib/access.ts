export const ACCESS_PERMISSIONS = [
  "events.view",
  "events.create",
  "events.edit",
  "events.cancel",
  "check_in.scan",
  "check_in.view",
  "members.view",
  "members.manage",
  "media.manage",
  "payout.view",
  "payout.manage",
  "community.edit",
  "discussions.moderate",
  "coupons.manage",
] as const

export type PermissionId = (typeof ACCESS_PERMISSIONS)[number]

export interface PermissionMeta {
  id: PermissionId
  label: string
  description: string
  sensitive?: boolean
  /** Rendered as a nested sub-option and only available when this is selected. */
  requires?: PermissionId
  /** Sub-group id (e.g. "discussion") rendered in a nested dropdown. */
  subGroup?: "discussion"
}

export interface PermissionGroup {
  id: string
  label: string
  permissions: PermissionMeta[]
}

export const PERMISSION_GROUPS: PermissionGroup[] = [
  {
    id: "events",
    label: "Events",
    permissions: [
      { id: "events.view", label: "View events", description: "See events and event details" },
      { id: "events.create", label: "Create events", description: "Create new events (drafts and published)" },
      { id: "events.edit", label: "Edit events", description: "Edit event details, pricing and capacity" },
      { id: "events.cancel", label: "Cancel events", description: "Request event cancellation. Chigzo approves it before tickets are refunded" },
      { id: "discussions.moderate", label: "Moderate discussions", description: "Remove messages and restrict people in event discussions", requires: "events.view", subGroup: "discussion" },
    ],
  },
  {
    id: "check_in",
    label: "Check-In",
    permissions: [
      { id: "check_in.scan", label: "Scan tickets", description: "Scan QR codes and manually check in attendees" },
      { id: "check_in.view", label: "View check-in records", description: "See check-in counts and attendee check-in list" },
    ],
  },
  {
    id: "members",
    label: "Members",
    permissions: [
      { id: "members.view", label: "View members", description: "See the community member list" },
      { id: "members.manage", label: "Manage members", description: "Remove members from the community" },
    ],
  },
  {
    id: "media",
    label: "Media",
    permissions: [
      { id: "media.manage", label: "Manage media", description: "Upload and delete community and event media" },
    ],
  },
  {
    id: "payouts",
    label: "Payouts",
    permissions: [
      { id: "payout.view", label: "View financials & statements", description: "See sales, refunds, payouts and balance", sensitive: true },
    ],
  },
  {
    id: "promotions",
    label: "Promotions",
    permissions: [
      { id: "coupons.manage", label: "Manage coupons", description: "Create, edit, pause and archive community-funded coupons", sensitive: true },
    ],
  },
  {
    id: "community",
    label: "Community",
    permissions: [
      { id: "community.edit", label: "Edit community profile", description: "Change community details, logo, banner and socials", sensitive: true },
    ],
  },
]

export const PERMISSION_META: Record<PermissionId, PermissionMeta> = Object.fromEntries(
  PERMISSION_GROUPS.flatMap((g) => g.permissions.map((p) => [p.id, p])),
) as Record<PermissionId, PermissionMeta>

export const SENSITIVE_PERMISSIONS = new Set<PermissionId>(
  ACCESS_PERMISSIONS.filter((p) => PERMISSION_META[p]?.sensitive),
)

/**
 * Normalizes a selection for saving/editing:
 * - drops retired/unknown permissions (e.g. old "refunds.manage" grants)
 * - enforces "Moderate discussions" requires "View events"
 */
export function normalizePermissionSelection(input: readonly string[]): PermissionId[] {
  const set = new Set<string>(input.filter((p) => p in PERMISSION_META))
  if (set.has("discussions.moderate")) set.add("events.view")
  return ACCESS_PERMISSIONS.filter((p) => set.has(p))
}

export function visiblePermissions(input: readonly string[]): PermissionId[] {
  return ACCESS_PERMISSIONS.filter((p) => input.includes(p))
}

export const EVENT_SCOPED_PERMISSIONS = new Set<PermissionId>([
  "events.view",
  "events.edit",
  "events.cancel",
  "check_in.scan",
  "check_in.view",
  "discussions.moderate",
  "coupons.manage",
])

export type PresetId = "event_scanner" | "check_in_manager" | "co_organizer" | "custom"

export interface PermissionPreset {
  id: PresetId
  label: string
  description: string
  scope?: "community" | "event"
  permissions: PermissionId[]
}

export const PERMISSION_PRESETS: PermissionPreset[] = [
  {
    id: "event_scanner",
    label: "Event scanner",
    description: "Scan tickets for one event",
    scope: "event",
    permissions: ["check_in.scan"],
  },
  {
    id: "check_in_manager",
    label: "Check-in manager",
    description: "Scan and view check-in records",
    permissions: ["check_in.scan", "check_in.view"],
  },
  {
    id: "co_organizer",
    label: "Co-organizer",
    description: "Help run events, members, media and check-in",
    scope: "community",
    permissions: [
      "events.view",
      "events.create",
      "events.edit",
      "events.cancel",
      "check_in.scan",
      "check_in.view",
      "members.view",
      "members.manage",
      "media.manage",
      "community.edit",
      "discussions.moderate",
    ],
  },
  { id: "custom", label: "Custom", description: "Pick permissions manually", permissions: [] },
]

export interface CommunitySummary {
  id: string
  name: string
  category: string | null
  city: string | null
  state: string | null
  country: string | null
  community_avatar_url: string | null
  banner_url: string | null
  member_count: number | null
  deletion_grace_started_at: string | null
  closed_at: string | null
  is_hidden: boolean | null
}

export interface EventSummary {
  id: string
  title: string
  start_date: string | null
  end_date: string | null
  status: string | null
}

export interface EventGrant {
  grantId: string
  event: EventSummary
  permissions: PermissionId[]
}

export type AccessRelation =
  | {
      kind: "owner"
      community: CommunitySummary
      permissions: PermissionId[]
    }
  | {
      kind: "staff"
      community: CommunitySummary
      communityPermissions: PermissionId[]
      eventGrants: EventGrant[]
      grantIds: string[]
    }

export type AccessGrantStatus = "active" | "pending" | "expired" | "revoked"

export interface AccessGrantListRow {
  id: string
  community_id: string
  event_id: string | null
  email: string
  user_id: string | null
  permissions: PermissionId[]
  granted_by: string | null
  created_at: string
  updated_at: string
  activated_at: string | null
  revoked_at: string | null
  revoked_by: string | null
  expires_at: string | null
  status: AccessGrantStatus
  profile: {
    id: string
    first_name: string | null
    last_name: string | null
    username: string | null
    avatar_url: string | null
  } | null
  last_active_at: string | null
}

export interface ActivityRow {
  id: string
  community_id: string
  actor_id: string | null
  action: string
  target_type: string | null
  target_id: string | null
  summary: string
  details: Record<string, unknown>
  created_at: string
  actor: {
    id: string
    first_name: string | null
    last_name: string | null
    username: string | null
    avatar_url: string | null
  } | null
}

export const ACTIVITY_GROUPS: Array<{ id: string; label: string; actions: string[] }> = [
  { id: "all", label: "All activity", actions: [] },
  { id: "access", label: "Access changes", actions: ["access.granted", "access.updated", "access.revoked", "access.activated", "access.expired"] },
  { id: "check_in", label: "Check-in scans", actions: ["check_in.scanned"] },
  { id: "events", label: "Events", actions: ["event.created", "event.updated", "event.cancelled", "event.deleted"] },
  { id: "members", label: "Members", actions: ["member.removed"] },
  { id: "media", label: "Media", actions: ["media.uploaded", "media.deleted"] },
  { id: "finance", label: "Payouts & refunds", actions: ["refund.issued", "payout.confirmed", "payout.disputed", "payout.cancelled"] },
  { id: "settings", label: "Community settings", actions: ["community.updated"] },
  { id: "moderation", label: "Discussions", actions: ["discussion.message_removed", "discussion.user_restricted", "discussion.user_unrestricted"] },
  { id: "coupons", label: "Coupons", actions: ["coupon.created", "coupon.updated", "coupon.paused", "coupon.resumed", "coupon.archived"] },
]

export const ACTION_META: Record<string, { icon: string; label: string; group: string }> = {
  "access.granted": { icon: "🛡️", label: "Access granted", group: "access" },
  "access.updated": { icon: "🛡️", label: "Access updated", group: "access" },
  "access.revoked": { icon: "🛡️", label: "Access revoked", group: "access" },
  "access.activated": { icon: "🛡️", label: "Access activated", group: "access" },
  "access.expired": { icon: "🛡️", label: "Access expired", group: "access" },
  "check_in.scanned": { icon: "🎫", label: "Ticket scanned", group: "check_in" },
  "event.created": { icon: "✏️", label: "Event created", group: "events" },
  "event.updated": { icon: "✏️", label: "Event edited", group: "events" },
  "event.cancelled": { icon: "✏️", label: "Event cancelled", group: "events" },
  "event.deleted": { icon: "✏️", label: "Event deleted", group: "events" },
  "member.removed": { icon: "👥", label: "Member removed", group: "members" },
  "media.uploaded": { icon: "🖼️", label: "Media uploaded", group: "media" },
  "media.deleted": { icon: "🖼️", label: "Media deleted", group: "media" },
  "refund.issued": { icon: "💸", label: "Refund issued", group: "finance" },
  "payout.confirmed": { icon: "💸", label: "Payout confirmed", group: "finance" },
  "payout.disputed": { icon: "💸", label: "Payout disputed", group: "finance" },
  "payout.cancelled": { icon: "💸", label: "Payout cancelled", group: "finance" },
  "community.updated": { icon: "⚙️", label: "Community updated", group: "settings" },
  "discussion.message_removed": { icon: "💬", label: "Message removed", group: "moderation" },
  "discussion.user_restricted": { icon: "💬", label: "Person restricted", group: "moderation" },
  "discussion.user_unrestricted": { icon: "💬", label: "Restriction lifted", group: "moderation" },
  "coupon.created": { icon: "🏷️", label: "Coupon created", group: "coupons" },
  "coupon.updated": { icon: "🏷️", label: "Coupon edited", group: "coupons" },
  "coupon.paused": { icon: "🏷️", label: "Coupon paused", group: "coupons" },
  "coupon.resumed": { icon: "🏷️", label: "Coupon resumed", group: "coupons" },
  "coupon.archived": { icon: "🏷️", label: "Coupon archived", group: "coupons" },
}

export const RETIRED_PERMISSION_LABELS: Record<string, string> = {
  "refunds.manage": "Issue refunds (no longer available)",
}

export const OWNER_ONLY_NOTE =
  "Ownership transfer, deleting the community, bank details, and confirming payouts are never shared."

export type SectionId =
  | "dashboard"
  | "events"
  | "coupons"
  | "members"
  | "access"
  | "media"
  | "payout"
  | "check-in"
  | "settings"
  | "profile"

export function relationCan(
  relation: AccessRelation | null | undefined,
  permission: PermissionId,
  eventId?: string | null,
): boolean {
  if (!relation) return false
  if (relation.kind === "owner") return true
  if (relation.communityPermissions.includes(permission)) return true
  if (eventId) {
    const grant = relation.eventGrants.find((g) => g.event.id === eventId)
    if (grant?.permissions.includes(permission)) return true
  }
  return false
}

export function relationHasAnyPermission(
  relation: AccessRelation | null | undefined,
  permission: PermissionId,
): boolean {
  if (!relation) return false
  if (relation.kind === "owner") return true
  if (relation.communityPermissions.includes(permission)) return true
  return relation.eventGrants.some((g) => g.permissions.includes(permission))
}

export function relationCanSeeSection(relation: AccessRelation | null | undefined, section: string): boolean {
  if (!relation) return false
  if (relation.kind === "owner") return true
  switch (section) {
    case "dashboard":
      return false // non-owners land on their first allowed section
    case "access":
      return false // owner only
    case "events":
      return relationHasAnyPermission(relation, "events.view")
        || relationHasAnyPermission(relation, "events.create")
        || relationHasAnyPermission(relation, "events.edit")
        || relationHasAnyPermission(relation, "events.cancel")
    case "coupons":
      return relationHasAnyPermission(relation, "coupons.manage")
    case "members":
      return relationHasAnyPermission(relation, "members.view") || relationHasAnyPermission(relation, "members.manage")
    case "media":
      return relationHasAnyPermission(relation, "media.manage")
    case "payout":
      return relationHasAnyPermission(relation, "payout.view")
    case "check-in":
      return relationHasAnyPermission(relation, "check_in.scan") || relationHasAnyPermission(relation, "check_in.view")
    case "settings":
      return relationHasAnyPermission(relation, "community.edit")
    case "profile":
      return true
    default:
      return false
  }
}

const SECTION_ORDER: SectionId[] = [
  "dashboard",
  "events",
  "coupons",
  "check-in",
  "members",
  "media",
  "payout",
  "settings",
  "profile",
]

export function firstAllowedSection(relation: AccessRelation | null | undefined): string {
  if (!relation) return "profile"
  for (const section of SECTION_ORDER) {
    if (relationCanSeeSection(relation, section)) return section
  }
  return "profile"
}

export function relationDisplayName(relation: AccessRelation): string {
  if (relation.kind === "owner") return "Owner"
  const parts: string[] = []
  if (relation.communityPermissions.length > 0) parts.push("Team")
  if (relation.eventGrants.length > 0) {
    const onlyEvent = relation.eventGrants[0].event.title
    parts.push(relation.communityPermissions.length === 0
      ? `Check-in staff · ${onlyEvent}${relation.eventGrants.length > 1 ? ` +${relation.eventGrants.length - 1}` : ""}`
      : "Event staff")
  }
  return parts.join(" · ") || "Staff"
}

export function relationPermissionSummary(relation: AccessRelation): string {
  if (relation.kind === "owner") return "All features"
  const all = new Set<PermissionId>(relation.communityPermissions)
  for (const g of relation.eventGrants) for (const p of g.permissions) all.add(p)
  const labels = Array.from(all).map((p) => PERMISSION_META[p]?.label ?? p)
  if (labels.length === 0) return "No permissions"
  if (labels.length <= 3) return labels.join(", ")
  return `${labels.slice(0, 2).join(", ")} +${labels.length - 2}`
}

export function permissionLabelSummary(permissions: PermissionId[]): string {
  const valid = visiblePermissions(permissions)
  if (valid.length === 0) return "No permissions"
  const labels = valid.map((p) => PERMISSION_META[p]?.label ?? p)
  if (labels.length <= 3) return labels.join(", ")
  return `${labels.slice(0, 2).join(", ")} +${labels.length - 2}`
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
}

export function formatRelativeTime(value: string | null | undefined): string {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  const diff = Date.now() - d.getTime()
  if (diff < 60_000) return "Just now"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

// supabase/tests/organizer_access.test.ts
// Static regression guards for scoped organizer access:
// - delegated access lives outside community_members (customer app untouched)
// - permission helpers + RLS additions
// - self-join permissions escalation guard
// - check-in scanner attribution + activity log
// - edge function authorization boundaries
import { assert } from "jsr:@std/assert"

const migration = await Deno.readTextFile(
  new URL("../migrations/202612200001_organizer_access_foundation.sql", import.meta.url),
)
const authzMigration = await Deno.readTextFile(
  new URL("../migrations/202612200002_organizer_access_authorization.sql", import.meta.url),
)
const authzShared = await Deno.readTextFile(
  new URL("../functions/_shared/authz.ts", import.meta.url),
)

Deno.test("grants + activity tables are separate from community_members", () => {
  assert(migration.includes("CREATE TABLE IF NOT EXISTS public.organizer_access_grants"))
  assert(migration.includes("CREATE TABLE IF NOT EXISTS public.organizer_activity"))
  assert(migration.includes("ALTER TABLE public.organizer_access_grants ENABLE ROW LEVEL SECURITY"))
  assert(migration.includes("REVOKE ALL ON public.organizer_access_grants FROM PUBLIC, anon, authenticated"))
  assert(migration.includes("REVOKE ALL ON public.organizer_activity FROM PUBLIC, anon, authenticated"))
  // No migration in this feature inserts delegated staff into community_members.
  assert(!migration.includes("INSERT INTO public.community_members"))
})

Deno.test("permission helpers enforce owner, grants, expiry, revoke and legacy roles", () => {
  assert(migration.includes("CREATE OR REPLACE FUNCTION public.user_has_community_permission"))
  assert(migration.includes("CREATE OR REPLACE FUNCTION public.user_has_event_permission"))
  assert(migration.includes("g.revoked_at IS NULL"))
  assert(migration.includes("g.expires_at IS NULL OR g.expires_at > now()"))
  assert(migration.includes("p_permission = ANY(g.permissions)"))
  assert(migration.includes("cm.role = 'ORGANIZER'"))
  assert(migration.includes("cm.role = 'MODERATOR'"))
  // helper execute grants stay narrow
  assert(migration.includes("REVOKE ALL ON FUNCTION public.user_has_community_permission(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated"))
})

Deno.test("self-join cannot inject permissions into community_members", () => {
  assert(migration.includes("permissions = '{}'::JSONB"))
  assert(migration.includes("AND role = 'MEMBER'"))
})

Deno.test("RLS additions follow permission boundaries", () => {
  for (const policy of [
    "communities_grant_read",
    "communities_grant_update",
    "community_members_grant_read",
    "events_grant_select",
    "events_grant_insert",
    "events_grant_update",
    "registrations_grant_read",
    "payments_grant_read",
    "payout_items_grant_read",
    "payment_sales_grant_read",
    "media_grant_select",
    "media_grant_insert",
    "media_grant_delete",
    "event_messages_grant_select",
  ]) {
    assert(migration.includes(`CREATE POLICY ${policy}`), `missing policy ${policy}`)
  }
  assert(migration.includes("has_community_permission(community_id, 'events.create')"))
  assert(migration.includes("has_community_permission(community_id, 'events.edit')"))
  // scan-only staff do not get direct registrations SELECT access
  const regPolicy = migration.slice(
    migration.indexOf("CREATE POLICY registrations_grant_read"),
    migration.indexOf("-- payments"),
  )
  assert(!regPolicy.includes("'check_in.scan'"), "scan-only must not grant registrations table read")
})

Deno.test("check-in RPC records scanner and logs activity", () => {
  assert(migration.includes("ADD COLUMN IF NOT EXISTS checked_in_by UUID"))
  assert(migration.includes("DROP FUNCTION IF EXISTS public.check_in_registration(TEXT)"))
  assert(migration.includes("p_checked_in_by UUID DEFAULT NULL"))
  assert(migration.includes("'check_in.scanned'"))
  assert(migration.includes("checked_in_by = p_checked_in_by"))
})

Deno.test("financial and cancellation RPCs use permission helpers", () => {
  assert(authzMigration.includes("SELECT public.has_community_permission(p_community_id, 'payout.view')"))
  assert(authzMigration.includes("public.user_has_community_permission(auth.uid(), v_payout_community_id, 'payout.manage')"))
  assert(authzMigration.includes("public.user_has_event_permission(p_caller_id, p_event_id, 'events.cancel')"))
  assert(authzMigration.includes("public.user_has_community_permission(p_caller_id, v_community_id, 'refunds.manage')"))
})

Deno.test("edge access endpoints gate on ownership and validate input", () => {
  const grant = Deno.readTextFileSync(new URL("../functions/access-grant/index.ts", import.meta.url))
  const list = Deno.readTextFileSync(new URL("../functions/access-list/index.ts", import.meta.url))
  const revoke = Deno.readTextFileSync(new URL("../functions/access-revoke/index.ts", import.meta.url))
  const activity = Deno.readTextFileSync(new URL("../functions/get-organizer-activity/index.ts", import.meta.url))
  assert(grant.includes("canManageAccess"))
  assert(grant.includes("Only the community owner can manage access"))
  assert(grant.includes("EVENT_SCOPED_PERMISSIONS"))
  assert(grant.includes("sanitizePermissions"))
  assert(list.includes("Only the community owner can view access"))
  assert(revoke.includes("Only the community owner can manage access"))
  assert(activity.includes("Only the community owner can view activity"))
})

Deno.test("edge permissions for existing organizer actions", () => {
  const checkIn = Deno.readTextFileSync(new URL("../functions/check-in/index.ts", import.meta.url))
  // scan_ticket checks check_in.scan for this actor itself (rbac_tix_db.test.ts).
  assert(checkIn.includes('rpc("scan_ticket"'))
  assert(checkIn.includes("p_actor: user.id"))

  const removeMember = Deno.readTextFileSync(new URL("../functions/remove-member/index.ts", import.meta.url))
  assert(removeMember.includes('"members.manage"'))

  const refund = Deno.readTextFileSync(new URL("../functions/issue-refund/index.ts", import.meta.url))
  assert(refund.includes("Only platform administrators can issue refunds."))
  assert(refund.includes("callerProfile?.is_admin !== true"))

  const upload = Deno.readTextFileSync(new URL("../functions/create-upload-signature/index.ts", import.meta.url))
  assert(upload.includes('purpose !== "avatars"'))
  assert(upload.includes("community.edit"))
  assert(upload.includes("media.manage"))

  const profile = Deno.readTextFileSync(new URL("../functions/update-community-profile/index.ts", import.meta.url))
  assert(profile.includes('"community.edit"'))
  assert(profile.includes("requestedCommunityId"))
})

Deno.test("selectable catalogue excludes refunds and discussion requires events.view", () => {
  assert(!authzShared.includes('  "refunds.manage",'))
  assert(authzShared.includes('if (unique.has("discussions.moderate")) unique.add("events.view")'))
  assert(migration.includes("'refunds.manage'")) // historical DB helper stays backward compatible
})

Deno.test("access changes broadcast and client refreshes on poll/focus/signal", () => {
  for (const fn of ["access-grant", "access-update", "access-revoke"]) {
    const src = Deno.readTextFileSync(new URL(`../functions/${fn}/index.ts`, import.meta.url))
    assert(src.includes("broadcastAccessChanged"), `${fn} must signal access changes`)
  }
  const utils = Deno.readTextFileSync(new URL("../functions/_shared/access-utils.ts", import.meta.url))
  assert(utils.includes("/realtime/v1/api/broadcast"))
  assert(utils.includes("access-user-${id}"))
  const ctx = Deno.readTextFileSync(new URL("../../apps/organizer-web/src/access-context.tsx", import.meta.url))
  assert(ctx.includes("ACCESS_POLL_INTERVAL_MS"))
  assert(ctx.includes("access-changed"))
  assert(ctx.includes("addEventListener(\"focus\""))
})

Deno.test("pending email grants bind on login and preserve cross-community access", () => {
  assert(authzShared.includes('.is("user_id", null)'))
  assert(authzShared.includes("access.activated"))
  assert(authzShared.includes("grantCommunityIds"))
  assert(authzShared.includes("eventGrants"))
})

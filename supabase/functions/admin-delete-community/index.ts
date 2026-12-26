import { blockerText, isUuid, json, serveUser, service } from "../_shared/http.ts"
import { GRACE_DAYS } from "../_shared/deletion.ts"

// Schedules a community to close after 30 days. The database refuses while any
// event, booking, refund, payout or balance is unresolved.
serveUser("admin-delete-community", { admin: true }, async ({ req, user, body }) => {
  if (!isUuid(body.community_id)) return json(req, 400, { error: "community_id is required." })
  const { data, error } = await service.rpc("schedule_community_closure", { p_community_id: body.community_id, p_actor_id: user.id })
  if (error) throw error
  if (data.ok) return json(req, 200, { success: true, scheduled: true, grace_days: GRACE_DAYS, closure: true })
  if (data.error === "blocked") {
    return json(req, 409, { error: `Cannot schedule closure. ${blockerText(data.blockers)}`, blockers: data.blockers })
  }
  const known: Record<string, [number, string]> = {
    not_found: [404, "Community not found."],
    already_closed: [409, "Community is already closed."],
    already_scheduled: [409, "Community closure is already scheduled."],
  }
  const [status, message] = known[data.error] ?? [500, "Something went wrong."]
  return json(req, status, { error: message })
})

import { isUuid, json, serveUser, service } from "../_shared/http.ts"

serveUser("admin-cancel-community-deletion", { admin: true }, async ({ req, user, body }) => {
  if (!isUuid(body.community_id)) return json(req, 400, { error: "community_id is required." })
  const { data, error } = await service.rpc("cancel_community_closure", {
    p_community_id: body.community_id, p_actor_id: user.id, p_by: "admin",
  })
  if (error) throw error
  if (data.ok) return json(req, 200, { success: true, cancelled: true })
  const known: Record<string, [number, string]> = {
    not_found: [404, "Community not found."],
    already_closed: [409, "Community is already closed and cannot be reopened."],
    not_scheduled: [409, "Community closure is not scheduled."],
    closing: [409, "Closure is already being processed and cannot be cancelled."],
  }
  const [status, message] = known[data.error] ?? [500, "Something went wrong."]
  return json(req, status, { error: message })
})

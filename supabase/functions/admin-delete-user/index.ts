import { blockerText, isUuid, json, serveUser, service } from "../_shared/http.ts"
import { GRACE_DAYS } from "../_shared/deletion.ts"

// Schedules a person's account for deletion after 30 days. Suspension is a
// separate action (admin_suspend_user) with its own eligibility check.
serveUser("admin-delete-user", { admin: true }, async ({ req, user, body }) => {
  if (!isUuid(body.user_id)) return json(req, 400, { error: "user_id is required." })
  if (body.user_id === user.id) return json(req, 400, { error: "Cannot act on yourself." })
  if (body.mode !== "grace") return json(req, 400, { error: "Use Suspend to block an account, or Schedule deletion to remove it." })

  const { data, error } = await service.rpc("start_account_deletion", { p_user_id: body.user_id, p_actor_id: user.id })
  if (error) throw error
  if (data.already) return json(req, 409, { error: "User already has a pending deletion." })
  if (data.error === "blocked") {
    // The messages are written to the account holder.
    const text = blockerText(data.blockers).replaceAll("You have", "They have").replaceAll("You are", "They are").replaceAll("of yours", "of theirs")
    return json(req, 409, { error: `This account can't be scheduled for deletion yet. ${text}`, blockers: data.blockers })
  }
  if (!data.ok) return json(req, 404, { error: "User not found." })
  return json(req, 200, { success: true, mode: "grace", grace_days: GRACE_DAYS })
})

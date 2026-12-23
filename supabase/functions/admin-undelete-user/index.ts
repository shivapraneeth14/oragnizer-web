import { isUuid, json, serveUser, service } from "../_shared/http.ts"
import { logError } from "../_shared/logger.ts"

// Cancels a scheduled deletion. It never lifts a suspension (AUTH-12): that is
// admin_restore_user. Accounts closed by the old suspend mode are reopened here.
serveUser("admin-undelete-user", { admin: true }, async ({ req, user, body }) => {
  if (!isUuid(body.user_id)) return json(req, 400, { error: "user_id is required." })
  const target = body.user_id
  const { data: profile, error: readError } = await service
    .from("profiles").select("deleted_at, deletion_grace_started_at").eq("id", target).maybeSingle()
  if (readError) throw readError
  if (!profile) return json(req, 404, { error: "User not found." })

  if (profile.deletion_grace_started_at) {
    const { data, error } = await service.rpc("cancel_account_deletion", { p_user_id: target, p_actor_id: user.id })
    if (error) throw error
    if (data.error === "purging") return json(req, 409, { error: "This account is being purged and can no longer be restored." })
    return json(req, 200, { success: true, mode: "grace" })
  }
  if (!profile.deleted_at) return json(req, 400, { error: "User is not deleted." })

  // The sign-in ban goes first: if it fails nothing else has changed, so the
  // admin sees the account still closed and can try again.
  const { error: banError } = await service.auth.admin.updateUserById(target, { ban_duration: "none" })
  if (banError) {
    logError("admin-undelete-user unban", banError)
    return json(req, 502, { error: "The sign-in block could not be lifted, so nothing was changed. Please try again." })
  }
  const { error } = await service.from("profiles").update({ deleted_at: null }).eq("id", target)
  if (error) throw error
  const { error: auditError } = await service.from("audit_log").insert({
    actor_id: user.id, action: "user_restored", target_type: "user", target_id: target, details: { mode: "suspend" },
  })
  if (auditError) throw auditError
  return json(req, 200, { success: true, mode: "suspend" })
})

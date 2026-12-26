import { json, serveUser, service } from "../_shared/http.ts"
import { isValidConsentSource } from "../_shared/consent.ts"

// Keeps an account that is waiting to be deleted. The database gives the row to
// either this or the purge, never both.
serveUser("cancel-account-deletion", { rateLimitKey: "delete-account" }, async ({ req, user, body }) => {
  const { data, error } = await service.rpc("cancel_account_deletion", {
    p_user_id: user.id,
    p_actor_id: user.id,
    p_details: { source: isValidConsentSource(body.source) ? body.source : "mobile" },
  })
  if (error) throw error
  if (data.error === "purging") {
    return json(req, 409, { error: "Your account is being permanently deleted and can no longer be restored." })
  }
  if (!data.ok) return json(req, 404, { error: "Account not found." })
  return json(req, 200, { success: true, cancelled: data.cancelled })
})

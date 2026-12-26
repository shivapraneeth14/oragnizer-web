import { blockerText, json, serveUser, service } from "../_shared/http.ts"
import { DELETION_POLICY_VERSION, GRACE_DAYS } from "../_shared/deletion.ts"
import { checkPolicyAcknowledgement } from "../_shared/consent.ts"

// Starts the 30-day grace period. Eligibility, the state change and the audit
// row are one database transaction (start_account_deletion); nothing is deleted.
serveUser("delete-account", {}, async ({ req, user, body }) => {
  const ack = checkPolicyAcknowledgement(body, DELETION_POLICY_VERSION, "consent_accepted")
  if (!ack.ok) return json(req, 400, { error: ack.error })

  const { data, error } = await service.rpc("start_account_deletion", {
    p_user_id: user.id,
    p_actor_id: user.id,
    p_details: { consent_accepted: true, policy_version: DELETION_POLICY_VERSION, source: ack.source },
  })
  if (error) throw error
  if (data.error === "blocked") {
    return json(req, 409, { error: `You can't delete your account yet. ${blockerText(data.blockers)}`, blockers: data.blockers })
  }
  if (!data.ok) return json(req, 404, { error: "Account not found." })
  return json(req, 200, { success: true, grace_days: GRACE_DAYS, grace_started_at: data.grace_started_at })
})

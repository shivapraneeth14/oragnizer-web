import CheckInPanel from "../components/check-in/check-in-panel"
import { useAccess } from "../access-context"
import { relationHasAnyPermission } from "../lib/access"

// Owners and staff use the same server-checked door list; only the
// permissions differ.
export default function CheckInPage({ communityId }: { communityId: string | undefined }) {
  const { activeRelation } = useAccess()
  if (!communityId) return null
  const isOwner = !activeRelation || activeRelation.kind === "owner"
  return (
    <CheckInPanel
      key={communityId}
      communityId={communityId}
      canScan={isOwner || relationHasAnyPermission(activeRelation, "check_in.scan")}
      canView={isOwner || relationHasAnyPermission(activeRelation, "check_in.view")}
    />
  )
}

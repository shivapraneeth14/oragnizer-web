import type { LegalSection } from "./privacy-content"

// Account-deletion guidance for organizers, shown in Settings → Privacy.
// Matches start_account_deletion: owners are blocked until their community is
// closed; then a 30-day grace period runs, after which personal content is
// removed while financial/audit records are retained unlinked.

export const deletionSections: LegalSection[] = [
  {
    heading: "1. How to delete your account",
    body: (
      <p>
        Open the chigzo app or website, go to Profile → Delete Account, and
        confirm. Your account is scheduled for deletion and you are signed out.
        If you sign back in within 30 days you can keep your account. After 30
        days your profile, wishlist, reviews, notifications, and community
        memberships are permanently removed.
      </p>
    ),
  },
  {
    heading: "2. If you are an organizer",
    body: (
      <p>
        You cannot delete your account while you still own a live community
        (it holds a wallet balance and other users&apos; event data). Once every
        event has ended and all refunds and payouts are settled, ask support to
        close the community, and then delete your account.
      </p>
    ),
  },
  {
    heading: "3. What is retained",
    body: (
      <p>
        Registration and payment records and audit logs are retained for legal
        and financial purposes with your personal identifiers removed or
        unlinked so they can no longer be traced to you.
      </p>
    ),
  },
  {
    heading: "4. Need help?",
    body: (
      <p>
        Email{" "}
        <a className="text-cluvo-primary underline" href="mailto:chigzo.app@gmail.com">
          chigzo.app@gmail.com
        </a>{" "}
        and we will process your deletion request.
      </p>
    ),
  },
]

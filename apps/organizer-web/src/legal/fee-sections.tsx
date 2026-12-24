import type { LegalSection } from "./privacy-content"

// Factual description of the platform fee and settlement model as actually
// implemented (see supabase/functions/_shared/fees.ts). Shown in the
// organizer Settings → Privacy tab (Fees & Payouts dialog). Keep this in
// sync with the real fee code — never promise amounts the system does not
// collect or pay out.

export const feeSections: LegalSection[] = [
  {
    heading: "1. What attendees pay",
    body: (
      <p>
        When someone buys a ticket, they pay the discounted ticket price plus a
        chigzo platform fee. The fee is 6% of the original ticket price you set
        (before any coupon discount) by default, plus any applicable GST. GST is
        currently 0%. The fee and GST are shown as separate lines at checkout
        and are never reduced by a coupon.
      </p>
    ),
  },
  {
    heading: "2. What you receive",
    body: (
      <p>
        Without a coupon, you receive the full ticket price you set. With a
        community-funded coupon, your share is the discounted ticket price.
        With a platform-funded coupon created by chigzo, you still receive the
        full original ticket price and chigzo covers the discount. The platform
        fee is charged on top of the ticket price and is not deducted from your
        share. Revenue from paid events is credited to your community wallet.
      </p>
    ),
  },
  {
    heading: "3. Refunds and cancellations",
    body: (
      <p>
        If an attendee cancels their own registration more than 24 hours before
        the event starts, the ticket price is refunded to them and the platform
        fee is kept. If you change the date or time of an event, people who booked
        before the change may do the same until the new start time. If you cancel the event, each non-attended registration is
        refunded the ticket price only — the platform fee is not refunded — and
        your wallet is debited for the ticket price you received.
      </p>
    ),
  },
  {
    heading: "4. Contact",
    body: (
      <p>
        Questions about fees or payouts:{" "}
        <a className="text-cluvo-primary underline" href="mailto:chigzo.app@gmail.com">
          chigzo.app@gmail.com
        </a>
      </p>
    ),
  },
]

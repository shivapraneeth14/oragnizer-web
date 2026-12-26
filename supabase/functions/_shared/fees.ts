// Percent platform fee — the ONE place edge functions compute money.
//
//   B = original ticket price before coupon
//   F_net = round(B * commission_percent / 100)   (always on original B)
//   G = round(F_net * gst_percent / 100)          (GST is currently 0%)
//   F_total = F_net + G                           -> payments.platform_fee
//
// Everything is integer paise. Callers persist the full breakdown at order
// creation; confirmation, refunds and statements read the locked snapshot.
export const DEFAULT_COMMISSION_PERCENT = 6
export const DEFAULT_GST_PERCENT = 0
/** Razorpay's smallest payment and smallest refund, in TEST and live. */
export const MIN_PROVIDER_AMOUNT_PAISE = 100

export interface FeeBreakdown {
  net: number
  gst: number
  total: number
}

/** Platform fee for one ticket: commission_percent of the original ticket price. */
export function platformFeeForTicket(
  baseTicketPaise: number,
  commissionPercent: number | null | undefined,
  gstPercent: number | null | undefined = DEFAULT_GST_PERCENT,
): FeeBreakdown {
  const raw = commissionPercent ?? DEFAULT_COMMISSION_PERCENT
  const parsed = Number(raw)
  const pct = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 100) : DEFAULT_COMMISSION_PERCENT
  const rawGst = gstPercent ?? DEFAULT_GST_PERCENT
  const parsedGst = Number(rawGst)
  const gstPct = Number.isFinite(parsedGst) ? Math.min(Math.max(parsedGst, 0), 100) : DEFAULT_GST_PERCENT
  const base = Number.isFinite(Number(baseTicketPaise)) ? Math.max(0, Math.trunc(Number(baseTicketPaise))) : 0
  // Rates have two decimals, so whole numbers give the exact half-up result the database charges.
  const share = (paise: number, percent: number) => Math.floor((paise * Math.round(percent * 100) + 5000) / 10000)
  const net = share(base, pct)
  const gst = share(net, gstPct)
  return { net, gst, total: net + gst }
}

export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5)
}

/** Paise as customers read it: ₹350, ₹424.15, ₹1,06,000. Never rounded. */
export function rupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", {
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`
}

/**
 * Razorpay cannot charge or refund 1-99 paise; zero needs no Razorpay call.
 * Same rule and wording as public.checkout_amount_error, which has the last word.
 */
export function checkoutAmountError(ticket: number, payable: number): { code: string; error: string } | null {
  const tooSmall = (paise: number) => paise > 0 && paise < MIN_PROVIDER_AMOUNT_PAISE
  if (tooSmall(payable)) {
    return {
      code: "below_minimum_payment",
      error: `The amount to pay would be ₹${(payable / 100).toFixed(2)}, and online payments start at ₹1. Use a different coupon or continue without one.`,
    }
  }
  if (tooSmall(ticket)) {
    return {
      code: "below_minimum_ticket",
      error: `This coupon would bring the ticket to ₹${(ticket / 100).toFixed(2)}, which could not be refunded because refunds start at ₹1. Use a different coupon or continue without one.`,
    }
  }
  return null
}

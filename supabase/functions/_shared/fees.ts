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
export const MIN_PAYABLE_AMOUNT_PAISE = 100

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
  const net = Math.round((base * pct) / 100)
  const gst = Math.round((net * gstPct) / 100)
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

/** The rate to print beside a fee that was fixed earlier: today's rate if it gives that fee, else the one that does. */
export function shownRate(basePaise: number, feePaise: number, currentPercent: number | null | undefined): number {
  const current = Number(currentPercent ?? DEFAULT_COMMISSION_PERCENT)
  if (!(basePaise > 0) || platformFeeForTicket(basePaise, current, 0).net === feePaise) return current
  return Math.round((feePaise * 10000) / basePaise) / 100
}

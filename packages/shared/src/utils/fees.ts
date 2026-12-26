// Percent platform fee — mirror of supabase/functions/_shared/fees.ts.
// Display only: all authoritative amounts come from the backend quote endpoint.
export const DEFAULT_COMMISSION_PERCENT = 6
export const DEFAULT_GST_PERCENT = 0
export const MIN_PAYABLE_AMOUNT_PAISE = 100

export interface FeeBreakdown {
  net: number
  gst: number
  total: number
}

/** Platform fee on the original ticket price before any coupon discount. */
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

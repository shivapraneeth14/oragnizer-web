import { platformFeeForTicket } from "./fees"

export interface CouponPreviewInput {
  base: number
  commissionPercent?: number | null
  gstPercent?: number | null
  type: string
  /** Percent, or rupees for a flat coupon, as typed. */
  value: string | number
  maxDiscount?: string | number | null
  funding: "organizer" | "platform"
}

/** What checkout will charge with this coupon, in paise. Fee half-up, percentage discount down. */
export function couponPreview(i: CouponPreviewInput) {
  const { base } = i
  const fee = platformFeeForTicket(base, i.commissionPercent, i.gstPercent)
  const value = Number(i.value || 0)
  let raw = i.type === "percentage"
    ? Math.floor((base * Math.round(Math.min(Math.max(value, 0), 100) * 100)) / 10000)
    : Math.round(value * 100)
  if (i.maxDiscount) raw = Math.min(raw, Math.round(Number(i.maxDiscount) * 100))
  const discount = Math.max(0, Math.min(raw, base))
  const customerTicket = base - discount
  const customerPays = customerTicket + fee.total
  const promoCost = i.funding === "platform" ? discount : 0
  // Razorpay cannot charge or refund 1-99 paise; checkout refuses the coupon then.
  const tooSmall = (paise: number) => paise > 0 && paise < 100
  return {
    base, discount, customerTicket, customerPays, promoCost,
    feeNet: fee.net, gst: fee.gst, feeTotal: fee.total,
    organizerShare: customerTicket + promoCost,
    platformNet: fee.net - promoCost,
    refused: tooSmall(customerPays)
      ? "Checkout refuses this coupon here: the amount to pay would be below ₹1."
      : tooSmall(customerTicket)
        ? "Checkout refuses this coupon here: the ticket would cost less than ₹1 and could not be refunded."
        : null,
    valid: discount > 0 && base > 0,
  }
}

import { assertEquals, assertThrows } from "jsr:@std/assert"
import { calculatePricing, CouponValidationError } from "./coupons.ts"

Deno.test("platform-funded coupon keeps organizer share at base ticket price", () => {
  const q = calculatePricing({
    baseTicket: 50000,
    commissionPercent: 6,
    gstPercent: 0,
    coupon: {
      id: "c1", code: "SAVE100", discount_type: "flat", discount_value: 10000,
      max_discount_amount: null, min_ticket_amount: 0,
      funding_source: "platform", creator_type: "admin",
    },
  })
  assertEquals(q.customer_ticket_amount, 40000)
  assertEquals(q.platform_fee, 3000)
  assertEquals(q.amount, 43000)
  assertEquals(q.organizer_share, 50000)
  assertEquals(q.platform_coupon_cost, 10000)
  assertEquals(q.amount + q.platform_coupon_cost, q.organizer_share + q.platform_fee)
})

Deno.test("organizer-funded coupon reduces organizer share", () => {
  const q = calculatePricing({
    baseTicket: 50000,
    commissionPercent: 6,
    gstPercent: 0,
    coupon: {
      id: "c2", code: "ORG100", discount_type: "flat", discount_value: 10000,
      max_discount_amount: null, min_ticket_amount: 0,
      funding_source: "organizer", creator_type: "organizer",
    },
  })
  assertEquals(q.organizer_share, 40000)
  assertEquals(q.platform_coupon_cost, 0)
  assertEquals(q.amount, 43000)
})

Deno.test("GST is charged only on the undiscounted platform fee", () => {
  const q = calculatePricing({
    baseTicket: 50000,
    commissionPercent: 6,
    gstPercent: 18,
    coupon: {
      id: "c1", code: "SAVE100", discount_type: "flat", discount_value: 10000,
      max_discount_amount: null, min_ticket_amount: 0,
      funding_source: "platform", creator_type: "admin",
    },
  })
  assertEquals(q.platform_fee_net, 3000)
  assertEquals(q.platform_fee_gst, 540)
  assertEquals(q.platform_fee, 3540)
  assertEquals(q.amount, 43540)
})

const withFlat = (base: number, off: number, commission = 6) => () =>
  calculatePricing({
    baseTicket: base, commissionPercent: commission, gstPercent: 0,
    coupon: { id: "c3", code: "BIG", discount_type: "flat", discount_value: off, max_discount_amount: null, min_ticket_amount: 0, funding_source: "organizer", creator_type: "organizer" },
  })

Deno.test("1-99 paise is refused, never fixed by shrinking the coupon", () => {
  // Ticket 9.00 + fee 0.54: a coupon of 8.99 leaves a 0.01 ticket and 0.55 to pay.
  assertThrows(withFlat(900, 899), CouponValidationError, "₹0.55")
  // 100% off a 10.00 ticket leaves only the 0.60 fee.
  assertThrows(withFlat(1000, 1000), CouponValidationError, "₹0.60")
  // 20.00 + 1.20: enough to pay (1.21), but a 0.01 ticket could not be refunded.
  assertThrows(withFlat(2000, 1999), CouponValidationError, "₹0.01")
  assertThrows(withFlat(2000, 1901), CouponValidationError, "₹0.99")
  assertThrows(() => calculatePricing({ baseTicket: 90, commissionPercent: 6, gstPercent: 0 }), CouponValidationError, "₹0.95")
})

Deno.test("exactly the minimum, zero ticket and zero payable are allowed", () => {
  const min = withFlat(2000, 1900)()
  assertEquals([min.customer_ticket_amount, min.amount], [100, 220])
  const full = withFlat(2000, 99999)()
  assertEquals([full.discount_amount, full.customer_ticket_amount, full.amount], [2000, 0, 120])
  const nothing = withFlat(2000, 2000, 0)()
  assertEquals([nothing.customer_ticket_amount, nothing.amount], [0, 0])
})


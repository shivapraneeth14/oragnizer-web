import { assertEquals } from "jsr:@std/assert"
import { calculatePricing } from "./coupons.ts"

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

Deno.test("huge fixed discount clamps to keep payable at the gateway minimum", () => {
  const q = calculatePricing({
    baseTicket: 100,
    commissionPercent: 6,
    gstPercent: 0,
    coupon: {
      id: "c3", code: "BIG", discount_type: "flat", discount_value: 99999,
      max_discount_amount: null, min_ticket_amount: 0,
      funding_source: "organizer", creator_type: "organizer",
    },
  })
  // Base 100 + fee 6 = 106. Safe discount is 6, leaving ticket 94 and total 100.
  assertEquals(q.discount_amount, 6)
  assertEquals(q.customer_ticket_amount, 94)
  assertEquals(q.amount, 100)
})

Deno.test("a coupon cannot take final payable below 100 paise", () => {
  const q = calculatePricing({
    baseTicket: 900,
    commissionPercent: 6,
    gstPercent: 0,
    coupon: {
      id: "c4", code: "TINY", discount_type: "flat", discount_value: 899,
      max_discount_amount: null, min_ticket_amount: 0,
      funding_source: "organizer", creator_type: "organizer",
    },
  })
  assertEquals(q.amount, 100)
  assertEquals(q.discount_amount, 854)
})

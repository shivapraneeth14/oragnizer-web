import { assertEquals } from "jsr:@std/assert"
import { platformFeeForTicket, shownRate } from "./fees.ts"

Deno.test("a reopened checkout shows the rate its fee was made with, never 0%", () => {
  assertEquals(shownRate(79950, 4797, 6), 6)
  assertEquals(shownRate(133, platformFeeForTicket(133, 6, 0).net, 6), 6)
  assertEquals(shownRate(100000, 6000, 8), 6)
  assertEquals(shownRate(0, 0, null), 6)
})

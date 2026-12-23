// DEP-08: a payment key from the wrong environment must stop every provider call.
import { assertThrows } from "jsr:@std/assert"
import { assertPaymentMode } from "../functions/_shared/razorpay.ts"

Deno.test("payment keys must match the environment", () => {
  assertPaymentMode("test", "rzp_test_abc")
  assertPaymentMode("production", "rzp_live_abc")
  assertThrows(() => assertPaymentMode("test", "rzp_live_abc"), Error, "does not match")
  assertThrows(() => assertPaymentMode("production", "rzp_test_abc"), Error, "does not match")
  assertThrows(() => assertPaymentMode("prod", "rzp_live_abc"), Error, "must be")
})

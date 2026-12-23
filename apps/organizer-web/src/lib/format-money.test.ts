import { describe, expect, it } from "vitest"
import { formatRupees } from "./format-money"

describe("formatRupees", () => {
  it("shows whole rupees plainly and paise exactly", () => {
    expect([35000, 79950, 64747, 1, 0, 10600000].map(formatRupees)).toEqual(["₹350", "₹799.50", "₹647.47", "₹0.01", "₹0", "₹1,06,000"])
  })
})

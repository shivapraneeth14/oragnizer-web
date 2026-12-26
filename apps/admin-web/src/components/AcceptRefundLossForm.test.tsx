import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { couponPreview } from "shared"
import { server } from "../test/setup"
import AcceptRefundLossForm from "./AcceptRefundLossForm"

const verify = vi.hoisted(() => vi.fn())
vi.mock("../lib/mfa", () => ({ verifyLoginCode: verify }))

describe("AcceptRefundLossForm", () => {
  beforeEach(() => { verify.mockReset() })
  it("needs a reason and a new code, then records the loss once", async () => {
    const sent: unknown[] = []
    server.use(http.post("http://127.0.0.1:54321/rest/v1/rpc/admin_accept_refund_loss", async ({ request }) => { sent.push(await request.json()); return HttpResponse.json({ ok: true }) }))
    const done = vi.fn()
    render(<AcceptRefundLossForm razorpayPaymentId="pay_1" refunded={40050} onClose={() => {}} onDone={done} />)
    expect(screen.getByText(/₹400.50/)).toBeInTheDocument()
    const save = screen.getByRole("button", { name: "Record as Chigzo's loss" })
    await userEvent.type(screen.getByLabelText(/authenticator/), "123456"); await userEvent.type(screen.getByLabelText(/Reason/), "short"); expect(save).toBeDisabled()
    await userEvent.type(screen.getByLabelText(/Reason/), " goodwill agreed"); await userEvent.click(save)
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
    expect(sent).toEqual([{ p_razorpay_payment_id: "pay_1", p_reason: "short goodwill agreed" }]); expect(verify).toHaveBeenCalledWith("123456")
  })
  it("a wrong code records nothing", async () => {
    verify.mockRejectedValue(new Error("That code is not right."))
    const done = vi.fn(); render(<AcceptRefundLossForm razorpayPaymentId="pay_1" refunded={100} onClose={() => {}} onDone={done} />)
    await userEvent.type(screen.getByLabelText(/Reason/), "goodwill agreed"); await userEvent.type(screen.getByLabelText(/authenticator/), "000000")
    await userEvent.click(screen.getByRole("button", { name: "Record as Chigzo's loss" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("not right"); expect(done).not.toHaveBeenCalled()
  })
})

describe("coupon preview matches checkout", () => {
  const p = (o: Partial<Parameters<typeof couponPreview>[0]>) => couponPreview({ base: 100000, type: "flat", value: 100, funding: "organizer", ...o })
  it("uses the community's own rate, fee half-up and discount down", () => {
    expect(p({ commissionPercent: 10 })).toMatchObject({ feeTotal: 10000, customerPays: 100000, organizerShare: 90000, refused: null })
    expect(p({ base: 9999, type: "percentage", value: 33 })).toMatchObject({ discount: 3299, feeTotal: 600, customerPays: 7300 })
    expect(p({ funding: "platform" })).toMatchObject({ organizerShare: 100000, promoCost: 10000, platformNet: -4000 })
  })
  it("no longer shrinks the discount: a full coupon leaves only the fee, 1-99 paise is refused", () => {
    expect(p({ type: "percentage", value: 100 })).toMatchObject({ discount: 100000, customerPays: 6000, refused: null })
    expect(p({ value: 999.5 }).refused).toMatch(/could not be refunded/)
    expect(p({ base: 1000, value: 9.99, commissionPercent: 0 }).refused).toMatch(/below ₹1/)
    expect(p({ value: 100, maxDiscount: 50 }).discount).toBe(5000)
  })
})

import { beforeEach, describe, it, expect, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { server } from "../test/setup"
import WalletCorrectionCard from "./WalletCorrectionCard"

const verify = vi.hoisted(() => vi.fn())
vi.mock("../lib/mfa", () => ({ verifyLoginCode: verify }))
const REST = "http://127.0.0.1:54321/rest/v1"

const fill = async (amount: string) => {
  await userEvent.clear(screen.getByLabelText(/\(₹\)/))
  await userEvent.type(screen.getByLabelText(/\(₹\)/), amount)
  await userEvent.clear(screen.getByLabelText(/Reason/)); await userEvent.type(screen.getByLabelText(/Reason/), "Venue damage agreed")
  await userEvent.clear(screen.getByLabelText(/Evidence/)); await userEvent.type(screen.getByLabelText(/Evidence/), "MAIL-2291")
  await userEvent.type(screen.getByLabelText(/authenticator/), "123456")
}

describe("WalletCorrectionCard", () => {
  beforeEach(() => verify.mockReset())

  it("sends exact paise after a new code, and retries a lost answer under the same identity", async () => {
    const sent: { p_request_id: string; p_amount: number }[] = []
    server.use(
      http.get(`${REST}/payment_chargebacks`, () => HttpResponse.json([])),
      http.post(`${REST}/rpc/admin_record_correction`, async ({ request }) => {
        sent.push((await request.json()) as (typeof sent)[number])
        return sent.length === 1 ? HttpResponse.json({ message: "x" }, { status: 500 }) : HttpResponse.json({ ok: true })
      }),
    )
    const done = vi.fn()
    render(<WalletCorrectionCard communityId="c1" onDone={done} />)
    await userEvent.click(screen.getByRole("button", { name: "Correct wallet" }))
    expect(screen.getByRole("button", { name: "Record correction" })).toBeDisabled()
    await fill("1,000"); expect(screen.getByRole("button", { name: "Record correction" })).toBeDisabled()
    await userEvent.clear(screen.getByLabelText(/authenticator/)); await fill("19.99")
    await userEvent.click(screen.getByRole("button", { name: "Record correction" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("will not be made twice")
    await userEvent.type(screen.getByLabelText(/authenticator/), "654321")
    await userEvent.click(screen.getByRole("button", { name: "Record correction" }))
    expect(await screen.findByRole("status")).toHaveTextContent("Correction recorded")
    expect(sent.map((s) => s.p_amount)).toEqual([-1999, -1999])
    expect(sent[0].p_request_id).toBe(sent[1].p_request_id)
    expect(verify).toHaveBeenCalledTimes(2); expect(done).toHaveBeenCalledOnce()
  })

  it("assigns a lost dispute, never above what was lost, and stops at a wrong code", async () => {
    const sent: unknown[] = []
    server.use(
      http.get(`${REST}/payment_chargebacks`, () => HttpResponse.json([{ dispute_id: "disp_1", deducted_amount: 106000 }])),
      http.post(`${REST}/rpc/admin_record_correction`, async ({ request }) => { sent.push(await request.json()); return HttpResponse.json({ ok: true }) }),
    )
    verify.mockRejectedValueOnce(new Error("Invalid code. Try again."))
    render(<WalletCorrectionCard communityId="c1" onDone={() => {}} />)
    await screen.findByText(/a lost customer dispute/)
    await userEvent.click(screen.getByRole("button", { name: "Correct wallet" }))
    await fill("1060.01"); expect(screen.getByRole("button", { name: "Record correction" })).toBeDisabled()
    await userEvent.clear(screen.getByLabelText(/authenticator/)); await fill("0")
    expect(screen.getByText(/₹1,060.00\.$/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Record correction" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid code"); expect(sent).toEqual([])
    await userEvent.type(screen.getByLabelText(/authenticator/), "654321")
    await userEvent.click(screen.getByRole("button", { name: "Record correction" }))
    await screen.findByRole("status")
    expect(sent[0]).toMatchObject({ p_amount: 0, p_dispute_id: "disp_1" })
  })
})

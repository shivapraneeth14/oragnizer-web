import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { server } from "../test/setup"
import SalesPauseCard from "./SalesPauseCard"

const RPC = "http://127.0.0.1:54321/rest/v1/rpc"

describe("SalesPauseCard", () => {
  it("needs a reason, sends it, and shows the state the server reports", async () => {
    let paused = false
    const sent: unknown[] = []
    server.use(
      http.post(`${RPC}/admin_get_sales_paused`, () => HttpResponse.json(paused)),
      http.post(`${RPC}/admin_set_sales_paused`, async ({ request }) => {
        sent.push(await request.json())
        paused = true
        return HttpResponse.json({ ok: true })
      }),
    )
    render(<SalesPauseCard />)
    await userEvent.click(await screen.findByRole("button", { name: "Pause bookings" }))
    const confirm = screen.getByRole("button", { name: "Pause all bookings" })
    expect(confirm).toBeDisabled()
    await userEvent.type(screen.getByLabelText(/Reason/), "Payment provider outage")
    await userEvent.click(confirm)
    expect(await screen.findByText("New bookings are paused")).toBeInTheDocument()
    expect(sent).toEqual([{ p_paused: true, p_reason: "Payment provider outage" }])
  })

  it("does not claim a state it could not read", async () => {
    server.use(http.post(`${RPC}/admin_get_sales_paused`, () => HttpResponse.json({ message: "x" }, { status: 500 })))
    render(<SalesPauseCard />)
    expect(await screen.findByRole("alert")).toHaveTextContent("could not check")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import PaymentAccounts from "./payment-accounts"

const { accounts, supabaseFetch } = vi.hoisted(() => ({
  accounts: { rows: [] as Record<string, unknown>[] },
  supabaseFetch: vi.fn(),
}))
vi.mock("../../supabase-fetch", () => ({ supabaseFetch }))
vi.mock("../../supabase", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: "token" } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ order: async () => ({ data: accounts.rows.map((r) => ({ ...r })) }) }) }),
    }),
  },
}))

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const activate = (id: string) => accounts.rows.forEach((r) => { r.is_active = r.id === id })
const radio = (name: RegExp) => screen.getByRole("radio", { name })

describe("choosing the payout account", () => {
  beforeEach(() => {
    accounts.rows = [
      { id: "b1", label: "Business", account_holder: "Asha", bank_ifsc: "HDFC0000001", bank_account_number: "xxxxxx1111", is_active: true },
      { id: "b2", label: "Personal", account_holder: "Asha", bank_ifsc: "SBIN0000002", bank_account_number: "xxxxxx2222", is_active: false },
      { id: "b3", label: "Old", account_holder: "Asha", bank_ifsc: "ICIC0000003", bank_account_number: "xxxxxx3333", is_active: false },
    ]
    supabaseFetch.mockReset().mockImplementation(async (_path: string, _token: string, body: { beneficiary_id: string }) => {
      activate(body.beneficiary_id)
      return reply(200, { success: true })
    })
  })
  afterEach(() => vi.restoreAllMocks())

  async function open(confirm = true) {
    const ask = vi.spyOn(window, "confirm").mockReturnValue(confirm)
    render(<PaymentAccounts communityId="c1" />)
    await screen.findByText("Business")
    return ask
  }

  it.each(["Personal", "Asha · SBIN0000002 · xxxxxx2222"])("changes the account when its text is clicked: %s", async (text) => {
    const ask = await open()
    await userEvent.click(screen.getByText(text))
    expect(ask).toHaveBeenCalledWith('Use "Personal" (xxxxxx2222) for payouts?')
    await waitFor(() => expect(radio(/Personal.*Active/)).toBeChecked())
    expect(radio(/Business/)).not.toBeChecked()
    expect(screen.getAllByText("Active")).toHaveLength(1)
    expect(supabaseFetch.mock.calls).toEqual([
      ["/functions/v1/switch-active-beneficiary", "token", { community_id: "c1", beneficiary_id: "b2" }],
    ])
  })

  it("changes nothing when the question is answered with no", async () => {
    await open(false)
    await userEvent.click(screen.getByText("Personal"))
    expect(supabaseFetch).not.toHaveBeenCalled()
    expect(radio(/Business/)).toBeChecked()
  })

  it("does nothing when the active account is clicked", async () => {
    const ask = await open()
    await userEvent.click(screen.getByText("Business"))
    expect(ask).not.toHaveBeenCalled()
    expect(supabaseFetch).not.toHaveBeenCalled()
  })

  it("removes an account without choosing it", async () => {
    const ask = await open()
    const row = screen.getByText("Personal").closest("div")!
    await userEvent.click(within(row).getByRole("button", { name: "Remove" }))
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask).toHaveBeenCalledWith('Remove "Personal"?')
    expect(supabaseFetch.mock.calls.map(([path]) => path)).toEqual(["/functions/v1/remove-beneficiary"])
  })

  it("ignores further clicks until the change is finished", async () => {
    let finish = () => {}
    supabaseFetch.mockImplementation(() => new Promise((resolve) => {
      finish = () => { activate("b2"); resolve(reply(200, { success: true })) }
    }))
    await open()
    await userEvent.click(screen.getByText("Personal"))
    expect(await screen.findByRole("status")).toHaveTextContent("Changing…")
    await userEvent.click(screen.getByText("Personal"))
    await userEvent.click(screen.getByText("Old"))
    screen.getAllByRole("button", { name: "Remove" }).forEach((button) => expect(button).toBeDisabled())
    expect(supabaseFetch).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(radio(/Personal/)).toBeChecked())
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(radio(/Old/)).toBeEnabled()
  })

  it("shows a refusal and keeps the old account", async () => {
    supabaseFetch.mockResolvedValue(reply(409, { error: "Community is closing" }))
    await open()
    await userEvent.click(screen.getByText("Personal"))
    expect(await screen.findByText("Community is closing")).toBeInTheDocument()
    await waitFor(() => expect(radio(/Business/)).toBeEnabled())
    expect(radio(/Business/)).toBeChecked()
  })

  it("shows the saved account when the answer is lost", async () => {
    supabaseFetch.mockImplementation(async () => { activate("b2"); throw new TypeError("Failed to fetch") })
    await open()
    await userEvent.click(screen.getByText("Personal"))
    expect(await screen.findByText("Something went wrong")).toBeInTheDocument()
    await waitFor(() => expect(radio(/Personal/)).toBeChecked())
  })
})

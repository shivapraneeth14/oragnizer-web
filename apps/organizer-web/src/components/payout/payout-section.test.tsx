import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import PayoutSection from "./payout-section"
import { server } from "../../test/setup"
import { http, HttpResponse } from "msw"

const BASE_URL = "http://127.0.0.1:54321"

describe("PayoutSection (Organizer Financial Observability & Payout Reconciliation)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders wallet balance and five-dimension settlement overview", async () => {
    render(<PayoutSection communityId="comm_mock_123" />)

    // Check main heading
    expect(screen.getByText("Payouts & Financial Settlements")).toBeInTheDocument()

    // Wait for balance and metrics to load
    await waitFor(() => {
      // Wallet balance card: ₹750
      expect(screen.getByText("₹750")).toBeInTheDocument()
      expect(screen.getByText(/Community Wallet Balance/i)).toBeInTheDocument()
    })

    // Check settlement summary dimensions
    await waitFor(() => {
      expect(screen.getByText("Net Earned")).toBeInTheDocument()
      expect(screen.getByText("In-Flight Pending")).toBeInTheDocument()
      expect(screen.getByText("Uncommitted Balance")).toBeInTheDocument()
    })
  })

  it("renders transaction passbook with filters", async () => {
    const user = userEvent.setup()
    render(<PayoutSection communityId="comm_mock_123" />)

    // Check transaction table renders
    await waitFor(() => {
      expect(screen.getByText(/All Community Financial Transactions/i)).toBeInTheDocument()
      expect(screen.getByText("Ticket sold")).toBeInTheDocument()
    })

    // Filter by Ticket Sales (In)
    const salesFilterBtn = screen.getByRole("button", { name: /Ticket Sales \(In\)/i })
    await user.click(salesFilterBtn)

    await waitFor(() => {
      expect(screen.getByText("Ticket sold")).toBeInTheDocument()
    })

    // User name appears only inside Details, not in the table row
    expect(screen.queryByText("Bob Taylor")).not.toBeInTheDocument()
    const row = screen.getByText("Ticket sold").closest("tr") as HTMLElement
    await user.click(within(row).getByRole("button", { name: "Details" }))
    expect(await screen.findByText("Bob Taylor")).toBeInTheDocument()
  })

  it("allows organizer to confirm a pending payout", async () => {
    const user = userEvent.setup()
    let confirmCalledWith: Record<string, unknown> | null = null

    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/organizer_confirm_manual_payout`, async ({ request }) => {
        confirmCalledWith = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ok: true, payout_id: "tx-payout-pending-1" })
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    // Wait for pending confirmation button in general pending banner
    const confirmBtn = await screen.findByRole("button", { name: /Accept & Confirm Payout/i })
    await user.click(confirmBtn)

    // Check confirmation RPC was dispatched with proper payout_id
    await waitFor(() => {
      expect(confirmCalledWith).toEqual({
        p_payout_id: "tx-payout-pending-1",
      })
      expect(
        screen.getByText(/successfully confirmed and reconciled with your community wallet/i)
      ).toBeInTheDocument()
    })
  })

  it("allows organizer to open dispute modal and submit a dispute reason", async () => {
    const user = userEvent.setup()
    let disputeCalledWith: Record<string, unknown> | null = null

    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/organizer_dispute_manual_payout`, async ({ request }) => {
        disputeCalledWith = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ok: true, payout_id: "tx-payout-pending-1", status: "disputed" })
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    // Click Dispute button in general pending banner
    const disputeBtns = await screen.findAllByRole("button", { name: /Dispute/i })
    await user.click(disputeBtns[0])

    // Modal should be open
    await waitFor(() => {
      expect(screen.getByText(/Dispute Manual Settlement/i)).toBeInTheDocument()
    })

    // Enter dispute reason
    const reasonInput = screen.getByPlaceholderText(/Funds not received in linked bank account/i)
    await user.type(reasonInput, "Bank statement shows UTR not credited to account")

    // Submit dispute
    const submitBtn = screen.getByRole("button", { name: /Submit Dispute/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(disputeCalledWith).toEqual({
        p_payout_id: "tx-payout-pending-1",
        p_reason: "Bank statement shows UTR not credited to account",
      })
      expect(screen.getByText(/Dispute recorded\. The admin team has been notified/i)).toBeInTheDocument()
    })
  })

  it("shows the custom error when dispute reason is empty", async () => {
    const user = userEvent.setup()
    render(<PayoutSection communityId="comm_mock_123" />)

    const disputeBtns = await screen.findAllByRole("button", { name: /Dispute/i })
    await user.click(disputeBtns[0])
    await screen.findByText(/Dispute Manual Settlement/i)

    await user.click(screen.getByRole("button", { name: /Submit Dispute/i }))

    expect(
      await screen.findByText(/Please provide a reason for disputing this payout\./i)
    ).toBeInTheDocument()
    expect(screen.getByText(/Dispute Manual Settlement/i)).toBeInTheDocument()
  })

  it("handles race condition gracefully when payout is no longer pending", async () => {
    const user = userEvent.setup()

    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/organizer_confirm_manual_payout`, async () => {
        return HttpResponse.json({
          ok: false,
          error: "invalid_payout_status",
          message: "Payout is no longer pending confirmation (current status: success).",
        })
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    const confirmBtn = await screen.findByRole("button", { name: /Accept & Confirm Payout/i })
    await user.click(confirmBtn)

    await waitFor(() => {
      expect(
        screen.getByText(/Payout is no longer pending confirmation \(current status: success\)/i)
      ).toBeInTheDocument()
    })
  })

  it("shows a statement error instead of misleading zero balances when the RPC fails", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, async () => {
        return HttpResponse.json(
          {
            code: "42P01",
            message: 'relation "calculated_refunds" does not exist',
          },
          { status: 400 }
        )
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    await waitFor(() => {
      expect(screen.getByText(/Financial statement unavailable/i)).toBeInTheDocument()
      expect(screen.getByText(/relation "calculated_refunds" does not exist/i)).toBeInTheDocument()
    })

    // The wallet balance still loads from its own RPC.
    expect(await screen.findByText("₹750")).toBeInTheDocument()

    // A failed statement must not be presented as an empty ledger.
    expect(screen.queryByText(/No transactions match the selected filter/i)).not.toBeInTheDocument()
    expect(screen.getByText(/transaction ledger could not be loaded/i)).toBeInTheDocument()
  })

  it("renders cancelled payout status badge and details correctly", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, async () => {
        return HttpResponse.json([
          {
            created_at: "2026-10-30T10:00:00Z",
            transaction_id: "tx-cancelled-payout-1",
            transaction_type: "payout_cancelled",
            status: "cancelled",
            description: "Payout → Tech Corp",
            reference_id: "UTR-CANCELLED-99",
            money_in: 0,
            money_out: 0,
            admin_notes: "Cancelled by admin due to incorrect IFSC code",
          },
        ])
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    await waitFor(() => {
      expect(screen.getByText("Cancelled")).toBeInTheDocument()
      expect(screen.getByText("Ref: UTR-CANCELLED-99")).toBeInTheDocument()
    })
  })

  it("shows refund money_out even when wallet_debit_amount is 0", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, async () => {
        return HttpResponse.json([
          {
            created_at: "2026-11-23T07:37:26Z",
            transaction_id: "tx-refund-1",
            transaction_type: "refund",
            status: "processed",
            description: "Refund: Ticket cancelled",
            reference_id: "rfnd_test_123",
            money_in: 0,
            money_out: 200,
            wallet_debit_amount: 0,
            reserved_amount: 0,
            gross_amount: 200,
            organizer_share: 200,
            running_balance: 0,
          },
        ])
      })
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    expect(await screen.findByText("-₹2")).toBeInTheDocument()
    expect(screen.queryByText("−₹0")).not.toBeInTheDocument()
  })

  it("shows organizer earnings instead of gross collections and the chigzo fee", async () => {
    const user = userEvent.setup()
    render(<PayoutSection communityId="comm_mock_123" />)

    // Event cards show earnings (₹500 collected − ₹30 fee = ₹470), not gross.
    expect(await screen.findByText("Earnings")).toBeInTheDocument()
    expect(screen.getAllByText("₹470").length).toBeGreaterThan(0)
    expect(screen.queryByText("Total Collected")).not.toBeInTheDocument()

    // Event statement shows the earnings card; fee-revealing cards are gone.
    await user.click((await screen.findAllByText("Test Workshop"))[0])
    expect(await screen.findByText("Organizer Earnings")).toBeInTheDocument()
    expect(screen.queryByText("Total Collected (incl. fee)")).not.toBeInTheDocument()
    expect(screen.queryByText("chigzo Fee")).not.toBeInTheDocument()
    expect(screen.getByText("Refunds Deducted")).toBeInTheDocument()
    expect(screen.getByText("Net Organizer Share")).toBeInTheDocument()
  })

  it("paginates the transaction passbook and resets on filter change", async () => {
    const user = userEvent.setup()
    const many = Array.from({ length: 12 }, (_, i) => ({
      created_at: new Date(Date.UTC(2026, 10, 30, 10, 0, i)).toISOString(),
      transaction_id: `tx-page-${i + 1}`,
      transaction_type: i % 2 === 0 ? "ticket_sale" : "refund",
      status: i % 2 === 0 ? "success" : "processed",
      description: `Transaction ${i + 1}`,
      reference_id: `REF-${i + 1}`,
      event_id: "event_mock_123",
      event_title: "Test Workshop",
      gross_amount: 1000,
      platform_fee: 60,
      organizer_share: 940,
      money_in: i % 2 === 0 ? 940 : 0,
      money_out: i % 2 === 0 ? 0 : 1000,
      wallet_debit_amount: 0,
      reserved_amount: 0,
    }))
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, () =>
        HttpResponse.json(many)
      )
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    await waitFor(() => {
      expect(screen.getByText(/Showing 1–10 of 12 transactions/)).toBeInTheDocument()
      expect(screen.getByText(/Page 1 of 2/)).toBeInTheDocument()
    })
    expect(screen.getByText("Ref: REF-12")).toBeInTheDocument()
    expect(screen.queryByText("Ref: REF-1")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Next" }))
    await waitFor(() => {
      expect(screen.getByText(/Showing 11–12 of 12 transactions/)).toBeInTheDocument()
      expect(screen.getByText("Ref: REF-1")).toBeInTheDocument()
    })

    await user.click(screen.getByRole("button", { name: /Ticket Sales \(In\)/i }))
    await waitFor(() => {
      expect(screen.getByText(/Showing 1–6 of 6 transactions/)).toBeInTheDocument()
      expect(screen.queryByText(/Page 2 of/)).not.toBeInTheDocument()
    })
  })

  it("lists a wallet correction with its reason, and shows the original price of a discounted sale", async () => {
    const at = "2026-12-24T05:00:00Z"
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, () =>
        HttpResponse.json([
          { transaction_id: "c1", created_at: at, transaction_type: "wallet_correction", status: "success", description: "Wallet correction", refund_reason: "Venue damage agreed", attendee_name: "Chigzo", money_in: 0, money_out: 5000, wallet_debit_amount: 5000, organizer_share: -5000 },
          { transaction_id: "s1", created_at: at, transaction_type: "ticket_sale", status: "success", description: "Ticket Purchase", gross_amount: 96000, base_ticket_amount: 100000, discount_amount: 10000, coupon_funding_source: "platform", platform_fee: 6000, organizer_share: 100000, money_in: 100000, money_out: 0 },
        ])
      )
    )
    render(<PayoutSection communityId="comm_mock_123" />)
    const row = (await screen.findByText("Venue damage agreed")).closest("tr") as HTMLElement
    expect(row).toHaveTextContent("Wallet correction"); expect(row).toHaveTextContent("-₹50")
    await userEvent.click(within(screen.getByText("Ticket sold").closest("tr") as HTMLElement).getByRole("button", { name: "Details" }))
    expect((await screen.findByText("Original Ticket Price")).parentElement).toHaveTextContent("₹1,000")
    expect(screen.queryByText(/Promo Cost/i)).not.toBeInTheDocument()
  })

  it("keeps refunds out of the Payouts (Out) filter", async () => {
    const user = userEvent.setup()
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_organizer_financial_statement`, () =>
        HttpResponse.json([
          {
            created_at: "2026-11-23T07:37:26Z",
            transaction_id: "tx-refund-only",
            transaction_type: "refund",
            status: "processed",
            description: "Refund: Ticket cancelled",
            reference_id: "rfnd_123",
            money_in: 0,
            money_out: 20000,
            wallet_debit_amount: 0,
            reserved_amount: 0,
          },
          {
            created_at: "2026-11-23T08:37:26Z",
            transaction_id: "tx-payout-confirmed",
            transaction_type: "payout_confirmed",
            status: "success",
            description: "Payout → Test Organizer",
            reference_id: "UTR999",
            money_in: 0,
            money_out: 25000,
            wallet_debit_amount: 25000,
            reserved_amount: 0,
          },
        ])
      )
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    await screen.findByText("Payout settled")

    await user.click(screen.getByRole("button", { name: /Payouts \(Out\)/i }))
    await waitFor(() => {
      expect(screen.getByText("Payout settled")).toBeInTheDocument()
      expect(screen.queryByText("Refund issued")).not.toBeInTheDocument()
    })

    await user.click(screen.getByRole("button", { name: /^Refunds$/i }))
    await waitFor(() => {
      expect(screen.getByText("Refund issued")).toBeInTheDocument()
      expect(screen.queryByText("Payout settled")).not.toBeInTheDocument()
    })
  })

  it("allows inspecting details for a pending payout without confirming", async () => {
    const user = userEvent.setup()
    render(<PayoutSection communityId="comm_mock_123" />)

    const desc = await screen.findByText("Payout sent — awaiting your confirmation")
    const row = desc.closest("tr")
    expect(row).not.toBeNull()
    expect(screen.queryByText("Test Organizer")).not.toBeInTheDocument()

    await user.click(within(row as HTMLElement).getByRole("button", { name: "Details" }))

    await waitFor(() => {
      expect(screen.getByText("Transaction Details")).toBeInTheDocument()
      // Reference appears in both the payout banner/card and the details dialog.
      expect(screen.getAllByText("UTR123456").length).toBeGreaterThanOrEqual(2)
    })
  })

  it("orders event cards with active latest events first and closed events last", async () => {
    const day = 86400000
    const future = new Date(Date.now() + 5 * day).toISOString()
    const mid = new Date(Date.now() + 2 * day).toISOString()
    const past = new Date(Date.now() - 5 * day).toISOString()

    server.use(
      http.get(`${BASE_URL}/rest/v1/events`, () =>
        HttpResponse.json([
          { id: "ev-old", title: "Old Closed Event", status: "completed", start_date: past, end_date: past, price: 0 },
          { id: "ev-new", title: "Newest Open Event", status: "published", start_date: future, end_date: future, price: 0 },
          { id: "ev-mid", title: "Mid Open Event", status: "published", start_date: mid, end_date: mid, price: 0 },
          { id: "ev-cancelled", title: "Cancelled Event", status: "cancelled", start_date: future, end_date: future, price: 0 },
        ])
      )
    )

    render(<PayoutSection communityId="comm_mock_123" />)

    await waitFor(() => {
      expect(screen.getByText("Newest Open Event")).toBeInTheDocument()
    })

    const titles = ["Newest Open Event", "Mid Open Event", "Cancelled Event", "Old Closed Event"]
    const order = screen
      .getAllByRole("heading", { level: 5 })
      .map((h) => h.textContent?.trim())
      .filter((t): t is string => Boolean(t && titles.includes(t)))

    expect(order).toEqual(titles)
  })
})

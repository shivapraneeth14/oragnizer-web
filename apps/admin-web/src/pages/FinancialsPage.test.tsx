import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import FinancialsPage from "./FinancialsPage"
import { server } from "../test/setup"
import { http, HttpResponse } from "msw"

const BASE_URL = "http://127.0.0.1:54321"

// Mock useAuth
vi.mock("../Auth", () => ({
  useAuth: () => ({
    user: { id: "admin-user-id", email: "admin@chigzo.com" },
  }),
}))

describe("FinancialsPage (Admin Financial Observability & Control)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders financial dashboard and loads community financial data", async () => {
    render(<FinancialsPage />)

    // Main heading after loading completes
    expect(await screen.findByText(/Financials & Event Passbook/i)).toBeInTheDocument()

    // Wait for communities to load in dropdown
    await waitFor(() => {
      expect(screen.getByText(/Admin Audit Community/i)).toBeInTheDocument()
    })

    // Check KPI cards render
    await waitFor(() => {
      expect(screen.getByText("Total Collected (incl. fee)")).toBeInTheDocument()
      expect(screen.getByText("Platform Fee Net")).toBeInTheDocument()
      expect(screen.getByText("Platform Net Revenue")).toBeInTheDocument()
      expect(screen.getByText("Payouts Settled")).toBeInTheDocument()
    })
  })

  it("calculates and displays KPI values from transactions accurately", async () => {
    render(<FinancialsPage />)

    // Wait for statement data to be processed into KPIs
    // In our mock: ticket_sale gross 100000 paise (₹1,000.00), platform_fee 6000 paise (₹60.00), refund money_out 50000 paise (₹500.00)
    await waitFor(() => {
      expect(screen.getAllByText("₹1,000.00").length).toBeGreaterThan(0)
      expect(screen.getAllByText("₹60.00").length).toBeGreaterThan(0)
      expect(screen.getAllByText("₹500.00").length).toBeGreaterThan(0)
    })
  })

  it("filters ledger transactions by type", async () => {
    const user = userEvent.setup()
    render(<FinancialsPage />)

    // Wait for ledger table to load
    await waitFor(() => {
      expect(screen.getByText(/Consolidated Passbook Ledger/i)).toBeInTheDocument()
    })

    // Click "Refunds (Debits)" filter button
    const refundsFilterBtn = screen.getByRole("button", { name: /Refunds \(Debits\)/i })
    await user.click(refundsFilterBtn)

    // Should still display table with filtered rows
    await waitFor(() => {
      const rows = screen.getAllByRole("row")
      expect(rows.length).toBeGreaterThan(1)
    })
  })

  it("triggers financial reconciliation engine and displays summary", async () => {
    const user = userEvent.setup()
    render(<FinancialsPage />)

    // Click Reconciliation Audit button
    const reconBtn = await screen.findByRole("button", { name: /Reconciliation Audit/i })
    await user.click(reconBtn)

    // Check reconciliation panel opens and runs live 3-way balance audit
    await waitFor(() => {
      expect(screen.getByText(/3-Way Financial Reconciliation Engine/i)).toBeInTheDocument()
      expect(screen.getByText(/100% CLEAN/i)).toBeInTheDocument()
    })
  })

  it("opens manual payout modal with community details", async () => {
    const user = userEvent.setup()
    render(<FinancialsPage />)

    await waitFor(() => {
      expect(screen.getByText(/Admin Audit Community/i)).toBeInTheDocument()
    })

    const recordPayoutBtn = screen.getByRole("button", { name: /Record Manual Payout/i })
    await user.click(recordPayoutBtn)

    // ManualPayoutModal should open
    await waitFor(() => {
      expect(screen.getByText(/Record Manual Settlement \/ Payout/i)).toBeInTheDocument()
    })
  })

  it("masks the beneficiary account number and reveals it only on demand (WAL-17)", async () => {
    const user = userEvent.setup()
    render(<FinancialsPage />)

    await waitFor(() => {
      expect(screen.getByText(/Admin Audit Community/i)).toBeInTheDocument()
    })

    // Masked by default: last 4 only, full number not in the DOM.
    expect(await screen.findByText(/••••••1012/)).toBeInTheDocument()
    expect(screen.queryByText(/987654321012/)).not.toBeInTheDocument()

    // Reveal is an explicit, audited action.
    await user.click(screen.getByRole("button", { name: /Reveal full number/i }))

    expect(await screen.findByText(/987654321012/)).toBeInTheDocument()
  })

  it("does not count cancelled payouts into payoutsPending (VER-MS-003)", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_admin_financial_statement`, () => {
        return HttpResponse.json([
          {
            transaction_id: "tx-payout-cancelled",
            id: "tx-payout-cancelled",
            event_id: "event_mock_admin_1",
            event_title: "Admin Super Event",
            transaction_type: "payout_manual",
            money_in: 0,
            money_out: 25000,
            gross_amount: 0,
            platform_fee: 0,
            running_balance: 50000,
            balance_after: 50000,
            status: "cancelled",
            created_at: new Date().toISOString(),
          },
        ])
      })
    )

    render(<FinancialsPage />)

    // Wait for statement to load
    await waitFor(() => {
      expect(screen.getByText(/Financials & Event Passbook/i)).toBeInTheDocument()
    })

    // "locked" label should NOT be rendered when there are no pending or disputed payouts
    expect(screen.queryByText(/locked:/i)).not.toBeInTheDocument()
    // Should NOT display "+₹250.00 pending" anywhere
    expect(screen.queryByText(/\+₹250\.00 pending/i)).not.toBeInTheDocument()
  })

  it("takes a payout on its way off the event's remaining due (WAL-2)", async () => {
    const row = { id: "x", event_id: "event_mock_admin_1", event_title: "Admin Super Event", platform_fee: 0, running_balance: 0, created_at: new Date().toISOString() }
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_admin_financial_statement`, () => HttpResponse.json([
        { ...row, transaction_id: "sale", transaction_type: "ticket_sale", gross_amount: 64000, organizer_share: 64000, money_in: 64000, money_out: 0, wallet_debit_amount: 0, reserved_amount: 0, status: "success" },
        // As the server sends it: nothing has left the wallet yet, the amount is reserved.
        { ...row, transaction_id: "payout", transaction_type: "payout_pending", gross_amount: 30000, organizer_share: 30000, money_in: 0, money_out: 0, wallet_debit_amount: 0, reserved_amount: 30000, status: "pending_confirmation" },
      ]))
    )
    render(<FinancialsPage />)
    expect(await screen.findByText(/\+₹300\.00 pend\./)).toBeInTheDocument()
    expect(screen.getAllByText("₹340.00").length).toBeGreaterThan(0)
  })

  it("shows refund money_out even when wallet_debit_amount is 0", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/get_admin_financial_statement`, () => {
        return HttpResponse.json([
          {
            transaction_id: "tx-refund-1",
            id: "tx-refund-1",
            event_id: "event_mock_admin_1",
            event_title: "Admin Super Event",
            transaction_type: "refund",
            money_in: 0,
            money_out: 200,
            wallet_debit_amount: 0,
            reserved_amount: 0,
            gross_amount: 200,
            platform_fee: 0,
            organizer_share: 200,
            running_balance: 0,
            status: "processed",
            created_at: new Date().toISOString(),
          },
        ])
      })
    )

    render(<FinancialsPage />)

    expect(await screen.findByText("−₹2.00")).toBeInTheDocument()
    expect(screen.queryByText("−₹0.00")).not.toBeInTheDocument()
  })
  it("loads failed-refund customer emails via admin RPC without querying protected profiles.email", async () => {
    let legacyProfilesRequested = false
    let rpcArgs: Record<string, unknown> | null = null

    server.use(
      http.get(`${BASE_URL}/rest/v1/profiles`, () => {
        legacyProfilesRequested = true
        return HttpResponse.json(
          { message: "permission denied for table profiles" },
          { status: 403 },
        )
      }),
      http.post(`${BASE_URL}/rest/v1/rpc/get_admin_profiles`, async ({ request }) => {
        rpcArgs = (await request.json()) as Record<string, unknown>
        return HttpResponse.json([
          {
            id: "customer-user-1",
            email: "owed.customer@example.com",
            first_name: "Owed",
            last_name: "Customer",
            username: "owed_customer",
            avatar_url: null,
            is_admin: false,
            created_at: new Date().toISOString(),
            deleted_at: null,
            deletion_grace_started_at: null,
          },
        ])
      }),
      http.get(`${BASE_URL}/rest/v1/payment_chargebacks`, () => HttpResponse.json([])),
      http.get(`${BASE_URL}/rest/v1/payments`, () => {
        return HttpResponse.json([
          {
            id: "pay-failed-refund-1",
            amount: 50000,
            refunded_amount: 0,
            refund_amount_due: 50000,
            refund_status: "failed",
            refund_settlement_type: null,
            refund_reason: "provider error",
            refund_attempt_count: 5,
            razorpay_payment_id: "pay_test_failed",
            registration_id: "reg-failed-refund-1",
            registrations: {
              id: "reg-failed-refund-1",
              user_id: "customer-user-1",
              event_id: "event_mock_admin_1",
              events: { title: "Admin Super Event" },
            },
          },
        ])
      }),
    )

    render(<FinancialsPage />)

    expect(await screen.findByText(/1 Failed Refund Still Owed to a Customer/i)).toBeInTheDocument()
    const reviewButton = screen.getByRole("button", { name: /Review Refunds \(1\)/i })
    await userEvent.setup().click(reviewButton)

    expect(await screen.findByText("owed.customer@example.com")).toBeInTheDocument()
    expect(rpcArgs).toEqual({
      p_include_deleted: true,
      p_deleted_only: false,
      p_scheduled_only: false,
    })
    expect(legacyProfilesRequested).toBe(false)
  })

})

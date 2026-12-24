import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import ManualPayoutModal, { type EventSettlementMeta } from "./ManualPayoutModal"
import { server } from "../test/setup"
import { http, HttpResponse } from "msw"

const BASE_URL = "http://127.0.0.1:54321"

describe("ManualPayoutModal (Financial Invariants & Security)", () => {
  const mockOnClose = vi.fn()
  const mockOnSuccess = vi.fn()

  const stableCommunity = {
    id: "comm-fin-123",
    name: "Bangalore Tech Hub",
    wallet_balance: 100000, // 100,000 paise = ₹1000.00
  }

  const stableEvents = [
    { id: "event-1", title: "React Meetup" },
    { id: "event-2", title: "Go Workshop" },
  ]

  const stableSummaries: EventSettlementMeta[] = [
    {
      id: "event-1",
      title: "React Meetup",
      gross: 60000,
      platformFee: 3600,
      refunds: 0,
      settled: 0,
      pending: 0,
      remainingBalance: 56400,
    },
    {
      id: "event-2",
      title: "Go Workshop",
      gross: 0,
      platformFee: 0,
      refunds: 0,
      settled: 0,
      pending: 0,
      remainingBalance: 0,
    },
  ]

  const stableBeneficiary = {
    account_holder: "Acme Tech Services",
    bank_account_number: "987654321012",
    bank_ifsc: "HDFC0000123",
    label: "Main Business Account",
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders community information and converts wallet balance to rupees accurately", () => {
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    expect(screen.getByText("Record Manual Settlement / Payout")).toBeInTheDocument()
    expect(screen.getByText("Bangalore Tech Hub")).toBeInTheDocument()
    // 100,000 paise = ₹1,000.00
    expect(screen.getByText("₹1,000.00")).toBeInTheDocument()
  })

  it("rejects payout submission when amount is empty or zero", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const form = container.querySelector("form")!
    form.noValidate = true

    const amountInput = screen.getByPlaceholderText("0.00")
    await user.clear(amountInput)

    fireEvent.submit(form)

    expect(await screen.findByText(/Please enter a valid payout amount greater than ₹0/i)).toBeInTheDocument()
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("auto-fills selected event remaining due and clears when switching to a zero-balance event", async () => {
    const user = userEvent.setup()
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    expect(amountInput).toHaveValue(564)

    // First combobox is the event selector in specific-event scope
    const eventSelect = screen.getAllByRole("combobox")[0]
    await user.selectOptions(eventSelect, "event-2")

    expect(amountInput).toHaveValue(null)
    expect(await screen.findByText(/No unsettled amount is available for Go Workshop/i)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })).toBeDisabled()
  })

  it("blocks amounts above selected event remaining due and sends no RPC", async () => {
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    fireEvent.change(amountInput, { target: { value: "565" } })

    expect(
      await screen.findByText(/Amount exceeds selected event remaining due \(₹564\.00\)/i)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })).toBeDisabled()
  })

  it("blocks payout for an event that has not officially ended (WAL-7) and sends no RPC", async () => {
    const notEndedSummaries: EventSettlementMeta[] = [
      { id: "event-1", title: "React Meetup", gross: 60000, platformFee: 3600, refunds: 0, settled: 0, pending: 0, remainingBalance: 56400, eventEnded: false },
    ]
    const { container } = render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={[{ id: "event-1", title: "React Meetup" }]}
        eventSummaries={notEndedSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    expect(
      await screen.findByText(/Payout unlocks after React Meetup officially ends/i)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })).toBeDisabled()

    const form = container.querySelector("form")!
    form.noValidate = true
    fireEvent.submit(form)
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("shows every part of the organizer share, including discounts chigzo pays for", async () => {
    render(
      <ManualPayoutModal
        isOpen={true} onClose={mockOnClose} onSuccess={mockOnSuccess} community={stableCommunity}
        events={[stableEvents[0]]} beneficiary={stableBeneficiary}
        eventSummaries={[{ ...stableSummaries[0], gross: 470084, platformFee: 38376, promoCost: 105950, promoReversed: 0, netOrganizerTotal: 537658, remainingBalance: 537658 }]}
      />,
    )
    expect((await screen.findByText("Discounts chigzo pays for")).parentElement).toHaveTextContent("+₹1,059.50")
    expect(470084 - 38376 + 105950).toBe(537658)
  })

  it("Entire Wallet pays ended events by name and never sends a payout without one (WAL-1)", async () => {
    let single = 0
    let sent: { p_allocations: { event_id: string; amount: number }[] } | null = null
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_manual_payout`, () => { single++; return HttpResponse.json({ ok: true }) }),
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_combined_payout`, async ({ request }) => {
        sent = (await request.json()) as typeof sent
        return HttpResponse.json({ ok: true, transfer_id: "t-1" })
      })
    )
    const row = { platformFee: 0, refunds: 0, settled: 0, pending: 0 }
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={[
          { id: "event-1", title: "React Meetup", gross: 30000, remainingBalance: 30000, eventEnded: true, ...row },
          { id: "event-2", title: "Go Workshop", gross: 70000, remainingBalance: 70000, eventEnded: false, ...row },
        ]}
        beneficiary={stableBeneficiary}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /Entire Wallet/i }))
    expect(screen.getByText("Payout unlocks after the event ends")).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText(/UTR1234567890/), { target: { value: "UTR99887766" } })
    fireEvent.click(screen.getByRole("button", { name: /Record Payout & Notify Organizer/i }))
    await waitFor(() => expect(sent).not.toBeNull())
    expect(sent!.p_allocations).toEqual([{ event_id: "event-1", amount: 30000 }])
    expect(single).toBe(0)
  })

  it("warns administrator when payout amount exceeds available wallet balance", async () => {
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    // Wallet is ₹1,000 (100000 paise). Enter ₹1,500
    fireEvent.change(amountInput, { target: { value: "1500" } })

    expect(await screen.findByText(/exceeds available wallet balance/i)).toBeInTheDocument()
  })

  it("requires Banking UTR when Bank Transfer channel is selected", async () => {
    const { container } = render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const form = container.querySelector("form")!
    form.noValidate = true

    const amountInput = screen.getByPlaceholderText("0.00")
    fireEvent.change(amountInput, { target: { value: "500" } })

    fireEvent.submit(form)

    expect(await screen.findByText(/Please provide the Banking UTR or Transaction Reference Number/i)).toBeInTheDocument()
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("requires UPI ID and UTR when UPI channel is selected", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const form = container.querySelector("form")!
    form.noValidate = true

    const amountInput = screen.getByPlaceholderText("0.00")
    fireEvent.change(amountInput, { target: { value: "250" } })

    // Switch to UPI channel button
    const upiBtn = screen.getByRole("button", { name: /UPI Transfer/i })
    await user.click(upiBtn)

    fireEvent.submit(form)

    expect(await screen.findByText(/Please provide the Recipient UPI ID/i)).toBeInTheDocument()
  })

  it("converts rupees to integer paise and records manual payout successfully", async () => {
    let capturedPayload: Record<string, unknown> | null = null

    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_manual_payout`, async ({ request }) => {
        capturedPayload = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          ok: true,
          payout_id: "payout_captured_123",
          remaining_wallet_balance: 50000,
        })
      })
    )

    const user = userEvent.setup()
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    await user.clear(amountInput)
    // Enter ₹500.50 -> must convert to 50050 paise
    await user.type(amountInput, "500.50")

    const utrInput = screen.getByPlaceholderText("e.g. UTR1234567890")
    await user.type(utrInput, "UTR20261031TEST")

    const notesInput = screen.getByPlaceholderText(/e\.g\. Transferred via Corporate NetBanking/i)
    await user.type(notesInput, "Milestone payout release")

    const submitBtn = screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(mockOnSuccess).toHaveBeenCalledTimes(1)
      expect(mockOnClose).toHaveBeenCalledTimes(1)
    })

    // Verify mathematical invariant: rupees converted to integer paise
    expect(capturedPayload).not.null
    expect(capturedPayload!["p_amount"]).toBe(50050)
    expect(capturedPayload!["p_utr"]).toBe("UTR20261031TEST")
    expect(capturedPayload!["p_payment_method"]).toBe("IMPS")
    expect(capturedPayload!["p_community_id"]).toBe("comm-fin-123")
  })

  it("gracefully displays server rejection when uncommitted balance is exceeded", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_manual_payout`, () => {
        return HttpResponse.json({
          ok: false,
          error: "insufficient_uncommitted_balance",
          message: "Requested payout amount exceeds available uncommitted wallet balance. In-flight pending and disputed payouts are reserved.",
        })
      })
    )

    const user = userEvent.setup()
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    await user.clear(amountInput)
    await user.type(amountInput, "500")

    const utrInput = screen.getByPlaceholderText("e.g. UTR1234567890")
    await user.type(utrInput, "UTR_OVER_ALLOCATION")

    const submitBtn = screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })
    await user.click(submitBtn)

    expect(await screen.findByText(/Requested payout amount exceeds available uncommitted wallet balance/i)).toBeInTheDocument()
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("refreshes selected event remaining due after server reports fresh availability", async () => {
    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_manual_payout`, () => {
        // The shape the server really sends: an error whose details hold the refusal.
        const message = "Requested payout amount (₹564.00) exceeds available uncommitted event balance (₹200.00)."
        return HttpResponse.json({
          code: "P0001",
          message,
          hint: null,
          details: JSON.stringify({ ok: false, error: "insufficient_event_payable_balance", message, event_available_payable: 20000 }),
        }, { status: 400 })
      })
    )

    const user = userEvent.setup()
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const utrInput = screen.getByPlaceholderText("e.g. UTR1234567890")
    await user.type(utrInput, "UTR_STALE_AVAILABILITY")
    const submitBtn = screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })
    await user.click(submitBtn)

    expect(await screen.findByText(/Requested payout amount \(₹564\.00\) exceeds available uncommitted event balance \(₹200\.00\)/i)).toBeInTheDocument()
    expect(screen.getByText(/Amount exceeds selected event remaining due \(₹200\.00\)/i)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })).toBeDisabled()
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("prevents double-submission by disabling commit button while in-flight", async () => {
    let resolveRpc: (val: unknown) => void
    const rpcPromise = new Promise((resolve) => {
      resolveRpc = resolve
    })

    server.use(
      http.post(`${BASE_URL}/rest/v1/rpc/admin_record_manual_payout`, async () => {
        await rpcPromise
        return HttpResponse.json({ ok: true, payout_id: "payout_slow_123" })
      })
    )

    const user = userEvent.setup()
    render(
      <ManualPayoutModal
        isOpen={true}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
        community={stableCommunity}
        events={stableEvents}
        eventSummaries={stableSummaries}
        beneficiary={stableBeneficiary}
      />
    )

    const amountInput = screen.getByPlaceholderText("0.00")
    await user.clear(amountInput)
    await user.type(amountInput, "300")

    const utrInput = screen.getByPlaceholderText("e.g. UTR1234567890")
    await user.type(utrInput, "UTR_DEBOUNCE_TEST")

    const submitBtn = screen.getByRole("button", { name: /Record Payout & Notify Organizer/i })
    await user.click(submitBtn)

    // Button should show loading spinner and be disabled during in-flight call
    expect(screen.getByRole("button", { name: /Recording Payout\.\.\./i })).toBeDisabled()

    // Complete the call
    resolveRpc!({ ok: true })

    await waitFor(() => {
      expect(mockOnSuccess).toHaveBeenCalled()
    })
  })
})

import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import ReissuePayoutModal from "./ReissuePayoutModal"
import { FinancialTransaction } from "./TransactionDetailDrawer"

const sampleTx: FinancialTransaction = {
  transaction_id: "payout-dispute-uuid-1",
  created_at: "2026-10-31T04:00:00.000Z",
  transaction_type: "payout_disputed",
  status: "disputed",
  description: "Manual IMPS Payout → Acme Organizer",
  reference_id: "UTR-DISPUTED-123456",
  secondary_ref: null,
  attendee_name: "Acme Community",
  attendee_email: null,
  attendee_phone: null,
  registration_id: null,
  event_id: null,
  event_title: "General Community Wallet",
  check_in_status: null,
  gross_amount: 50000,
  platform_fee: 0,
  organizer_share: 50000,
  money_in: 0,
  money_out: 50000,
  running_balance: 100000,
  refund_reason: "Funds not credited.",
  admin_notes: null,
  payment_method: "IMPS",
  bank_details: null,
  confirmed_at: null,
}

describe("ReissuePayoutModal", () => {
  const mockOnClose = vi.fn()
  const mockOnSuccess = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("shows custom errors for empty UTR and short notes", async () => {
    const user = userEvent.setup()
    render(
      <ReissuePayoutModal
        isOpen={true}
        transaction={sampleTx}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
      />
    )

    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText("A valid new UTR / bank reference is required.")
    ).toBeInTheDocument()

    const utrInput = screen.getByPlaceholderText("e.g. 426818293541")
    // Same UTR in lowercase must still be rejected by the client.
    await user.type(utrInput, "utr-disputed-123456")
    await user.type(screen.getByPlaceholderText(/Explain why the original transfer failed/i), "short")
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText(/new UTR must be different from the disputed payout/i)
    ).toBeInTheDocument()

    await user.clear(utrInput)
    await user.type(utrInput, "UTR-NEW-999999")
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText(/Audit notes are required \(minimum 10 characters\)/i)
    ).toBeInTheDocument()
    expect(mockOnSuccess).not.toHaveBeenCalled()
  })

  it("enforces genuine structured evidence, not a padded text field", async () => {
    const user = userEvent.setup()
    render(
      <ReissuePayoutModal
        isOpen={true}
        transaction={sampleTx}
        onClose={mockOnClose}
        onSuccess={mockOnSuccess}
      />
    )

    await user.type(screen.getByPlaceholderText("e.g. 426818293541"), "UTR-NEW-999999")
    await user.type(
      screen.getByPlaceholderText(/Explain why the original transfer failed/i),
      "Bank confirmed the transfer bounced."
    )

    // No evidence type selected yet.
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText(/Select the kind of external proof you reviewed/i)
    ).toBeInTheDocument()

    await user.selectOptions(
      screen.getByRole("combobox", { name: /Kind of proof reviewed/i }),
      "bank_return_memo"
    )
    // Reference too short.
    await user.type(screen.getByPlaceholderText(/UTR trace id/i), "xx")
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(await screen.findByText(/Enter the external reference of the proof/i)).toBeInTheDocument()

    const refInput = screen.getByPlaceholderText(/UTR trace id/i)
    await user.clear(refInput)
    await user.type(refInput, "RMEMO-8891")

    // Placeholder / too-few-words description is rejected.
    await user.type(screen.getByPlaceholderText(/HDFC/i), "returned returned returned")
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText(/Describe the evidence in your own words/i)
    ).toBeInTheDocument()

    const descInput = screen.getByPlaceholderText(/HDFC/i)
    await user.clear(descInput)
    await user.type(
      descInput,
      "HDFC return memo RMEMO-8891 shows the IMPS was returned on 2026-12-20."
    )

    // Still not attested.
    await user.click(screen.getByRole("button", { name: "Reissue Payout" }))
    expect(
      await screen.findByText(/must attest that you have personally reviewed external proof/i)
    ).toBeInTheDocument()

    expect(mockOnSuccess).not.toHaveBeenCalled()
  })
})

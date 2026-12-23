import { useState, useEffect } from "react"
import { supabase } from "../../supabase"
import { supabaseFetch } from "../../supabase-fetch"

interface Props {
  communityId: string | undefined
}

interface Beneficiary {
  id: string
  cashfree_beneficiary_id: string
  account_holder: string
  bank_account_number: string
  bank_ifsc: string
  label: string
  is_active: boolean
  has_full_number?: boolean
}

export default function PaymentAccounts({ communityId }: Props) {
  const [beneficiaries, setBeneficiaries] = useState<Beneficiary[]>([])

  const [showAddForm, setShowAddForm] = useState(false)
  const [accountHolder, setAccountHolder] = useState("")
  const [ifsc, setIfsc] = useState("")
  const [accountNumber, setAccountNumber] = useState("")
  const [label, setLabel] = useState("")
  const [savingBeneficiary, setSavingBeneficiary] = useState(false)

  const [error, setError] = useState("")

  useEffect(() => {
    if (!communityId) return
    loadBeneficiaries()
  }, [communityId])

  async function loadBeneficiaries() {
    if (!communityId) return
    const { data } = await supabase
      .from("community_beneficiaries")
      .select("*")
      .eq("community_id", communityId)
      .order("created_at", { ascending: false })
    if (data) setBeneficiaries(data as Beneficiary[])
  }

  const handleSaveBeneficiary = async () => {
    if (!accountHolder.trim() || !ifsc.trim() || !accountNumber.trim()) {
      setError("All bank fields are required")
      return
    }
    setSavingBeneficiary(true)
    setError("")
    try {
      const token = (await supabase.auth.getSession()).data.session?.access_token
      if (!token) { setError("Not authenticated"); return }
      const res = await supabaseFetch("/functions/v1/create-beneficiary", token, {
        community_id: communityId,
        bank_account_holder: accountHolder.trim(),
        bank_ifsc: ifsc.trim(),
        bank_account_number: accountNumber.trim(),
        label: label.trim() || undefined,
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error || "Failed to save beneficiary"); return }
      setShowAddForm(false)
      setAccountHolder("")
      setIfsc("")
      setAccountNumber("")
      setLabel("")
      loadBeneficiaries()
    } catch {
      setError("Something went wrong")
    } finally {
      // Also after a refusal, or the button stays stuck on "saving".
      setSavingBeneficiary(false)
    }
  }

  const handleSwitchBeneficiary = async (beneficiaryId: string) => {
    setError("")
    try {
      const token = (await supabase.auth.getSession()).data.session?.access_token
      if (!token) { setError("Not authenticated"); return }
      const res = await supabaseFetch("/functions/v1/switch-active-beneficiary", token, {
        community_id: communityId,
        beneficiary_id: beneficiaryId,
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error || "Failed to switch"); return }
      loadBeneficiaries()
    } catch {
      setError("Something went wrong")
    }
  }

  const handleRemoveBeneficiary = async (beneficiary: Beneficiary) => {
    if (!window.confirm(`Remove "${beneficiary.label || beneficiary.account_holder}"?`)) return
    setError("")
    try {
      const token = (await supabase.auth.getSession()).data.session?.access_token
      if (!token) { setError("Not authenticated"); return }
      const res = await supabaseFetch("/functions/v1/remove-beneficiary", token, {
        community_id: communityId,
        beneficiary_id: beneficiary.id,
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error || "Failed to remove"); return }
      loadBeneficiaries()
    } catch {
      setError("Something went wrong")
    }
  }

  return (
    <div>
      <h3 className="font-display text-[22px] font-bold tracking-[-0.045em] text-cluvo-primary">Payment Accounts</h3>
      <p className="mt-2 text-sm text-neutral-500">
        Manage your saved bank accounts. The active account is used for withdrawals from the Payout page.
      </p>

      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}

      <div className="mt-6 space-y-2">
        {beneficiaries.map((b) => (
          <div key={b.id} className={`flex items-center justify-between rounded-lg border p-3 text-sm ${b.is_active ? "border-cluvo-primary bg-cluvo-primary/5" : "border-neutral-200"}`}>
            <div className="flex items-center gap-3 min-w-0">
              <input
                type="radio"
                name="active_beneficiary"
                checked={b.is_active}
                onChange={() => handleSwitchBeneficiary(b.id)}
                className="shrink-0 accent-cluvo-primary"
              />
              <div className="min-w-0">
                <p className="font-medium text-neutral-800 truncate">{b.label || b.account_holder}</p>
                <p className="text-xs text-neutral-500 truncate">{b.account_holder} · {b.bank_ifsc} · {b.bank_account_number}</p>
                {b.is_active && b.has_full_number === false && (
                  <p className="text-xs text-amber-700">Add this account again so we have its full number for payouts.</p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {!b.is_active && (
                <button
                  onClick={() => handleRemoveBeneficiary(b)}
                  className="text-xs text-red-500 hover:text-red-700"
                >
                  Remove
                </button>
              )}
            </div>
          </div>
        ))}
        {beneficiaries.length === 0 && (
          <p className="text-sm text-neutral-500 py-4">No bank accounts saved yet.</p>
        )}
      </div>

      {showAddForm && (
        <div className="mt-6 space-y-4 rounded-lg border border-neutral-200 bg-neutral-50 p-4">
          <h4 className="text-sm font-semibold text-neutral-700">Add Bank Account</h4>
          <div>
            <label htmlFor="beneficiary-account-holder" className="block text-sm font-medium text-neutral-700 mb-1">Account Holder Name</label>
            <input id="beneficiary-account-holder" value={accountHolder} onChange={(e) => setAccountHolder(e.target.value)}
              className="w-full chigzo-input"
              placeholder="John Doe" />
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="beneficiary-ifsc" className="block text-sm font-medium text-neutral-700 mb-1">IFSC Code</label>
              <input id="beneficiary-ifsc" value={ifsc} onChange={(e) => setIfsc(e.target.value)}
                className="w-full chigzo-input"
                placeholder="HDFC0001234" />
            </div>
            <div>
              <label htmlFor="beneficiary-account-number" className="block text-sm font-medium text-neutral-700 mb-1">Account Number</label>
              <input id="beneficiary-account-number" value={accountNumber} onChange={(e) => setAccountNumber(e.target.value)}
                className="w-full chigzo-input"
                placeholder="1234567890" />
            </div>
          </div>
          <div>
            <label htmlFor="beneficiary-label" className="block text-sm font-medium text-neutral-700 mb-1">Label (optional)</label>
            <input id="beneficiary-label" value={label} onChange={(e) => setLabel(e.target.value)}
              className="w-full chigzo-input"
              placeholder="e.g. Personal, Business" />
          </div>
          <div className="flex flex-col gap-3 sm:flex-row">
            <button type="button" onClick={handleSaveBeneficiary} disabled={savingBeneficiary}
              className="chigzo-btn chigzo-btn-primary w-full sm:w-auto">
              {savingBeneficiary ? "Saving..." : "Save"}
            </button>
            <button type="button" onClick={() => { setShowAddForm(false); setError("") }}
              className="chigzo-btn chigzo-btn-outline w-full sm:w-auto">
              Cancel
            </button>
          </div>
        </div>
      )}

      {!showAddForm && (
        <button onClick={() => setShowAddForm(true)}
          className="mt-4 text-sm font-medium text-cluvo-primary hover:underline">
          + Add Account
        </button>
      )}
    </div>
  )
}

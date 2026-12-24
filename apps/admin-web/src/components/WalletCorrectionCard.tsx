import { useCallback, useEffect, useId, useRef, useState } from "react"
import { supabase } from "../supabase"
import { verifyLoginCode } from "../lib/mfa"

interface LostDispute {
  dispute_id: string
  deducted_amount: number
}

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`

/** Exact paise from what was typed, or null when it is not a plain rupee amount. */
function toPaise(text: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim())
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null
}

/** The only way to change a wallet by hand: reason, evidence and a new authenticator code. */
export default function WalletCorrectionCard({ communityId, onDone }: { communityId: string; onDone: () => void }) {
  const [disputes, setDisputes] = useState<LostDispute[]>([])
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState("take")
  const [amount, setAmount] = useState("")
  const [reason, setReason] = useState("")
  const [evidence, setEvidence] = useState("")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  // Stays the same when a lost answer is retried, so one correction is never made twice.
  const request = useRef(crypto.randomUUID())
  const id = useId()

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from("payment_chargebacks")
      .select("dispute_id, deducted_amount")
      .eq("community_id", communityId)
      .not("journal_group_id", "is", null)
      .is("reversal_group_id", null)
      .is("allocated_at", null)
    if (error) setMessage({ ok: false, text: "Lost disputes could not be loaded. Please refresh." })
    else setDisputes((data ?? []) as LostDispute[])
  }, [communityId])
  useEffect(() => { void load() }, [load])

  const dispute = disputes.find((d) => d.dispute_id === kind)
  const paise = toPaise(amount)
  const ready = paise !== null && (dispute ? paise <= dispute.deducted_amount : paise > 0)
    && reason.trim().length >= 10 && evidence.trim().length >= 6 && /^\d{6}$/.test(code.trim())

  // A changed form is a different correction and gets its own identity.
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    request.current = crypto.randomUUID()
    set(e.target.value)
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || !ready || paise === null) return
    setBusy(true)
    setMessage(null)
    try {
      await verifyLoginCode(code)
      const { data, error } = await supabase.rpc("admin_record_correction", {
        p_request_id: request.current,
        p_community_id: communityId,
        p_amount: kind === "add" || paise === 0 ? paise : -paise,
        p_reason: reason.trim(),
        p_evidence: evidence.trim(),
        p_dispute_id: dispute?.dispute_id ?? null,
      })
      if (error) throw new Error("The correction may not have been saved. Enter a new code and try again; it will not be made twice.")
      if (!data?.ok) throw new Error(data?.error ?? "The correction was not saved.")
      request.current = crypto.randomUUID()
      setOpen(false); setKind("take"); setAmount(""); setReason(""); setEvidence("")
      setMessage({ ok: true, text: "Correction recorded." })
      await load()
      onDone()
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "The correction was not saved." })
    } finally {
      setCode("")
      setBusy(false)
    }
  }

  const field = "mt-1 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm"
  const label = "block text-sm font-medium text-neutral-700"
  return (
    <section aria-label="Wallet correction" className={`rounded-2xl border p-6 shadow-xs ${disputes.length ? "border-amber-300 bg-amber-50" : "border-neutral-200 bg-white"}`}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-neutral-900">Wallet correction</h3>
          <p className="mt-1 text-sm text-neutral-600">
            {disputes.length
              ? `This community has ${disputes.length === 1 ? "a lost customer dispute" : `${disputes.length} lost customer disputes`} (${rupees(disputes.reduce((n, d) => n + d.deducted_amount, 0))}). Decide who bears it; payouts for that event wait until then.`
              : "Add to or take from this community's wallet, with evidence. The owner is told, and the entry cannot be edited or deleted."}
          </p>
        </div>
        {!open && (
          <button type="button" onClick={() => { setMessage(null); setKind(disputes[0]?.dispute_id ?? "take"); setOpen(true) }} className="shrink-0 rounded-lg bg-neutral-900 px-4 py-2 text-sm font-semibold text-white hover:bg-neutral-700">
            Correct wallet
          </button>
        )}
      </div>
      {open && (
        <form onSubmit={submit} className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`${id}k`} className={label}>What to do</label>
            <select id={`${id}k`} value={kind} onChange={edit(setKind)} className={field}>
              {disputes.map((d) => <option key={d.dispute_id} value={d.dispute_id}>Assign lost dispute {d.dispute_id} ({rupees(d.deducted_amount)})</option>)}
              <option value="take">Take from the wallet</option>
              <option value="add">Add to the wallet</option>
            </select>
          </div>
          <div>
            <label htmlFor={`${id}a`} className={label}>{dispute ? "Organizer bears (₹)" : "Amount (₹)"}</label>
            <input id={`${id}a`} inputMode="decimal" value={amount} onChange={edit(setAmount)} className={field} />
            {dispute && <p className="mt-1 text-xs text-neutral-600">Enter 0 if Chigzo bears all of it. Chigzo bears the rest{paise !== null && paise <= dispute.deducted_amount ? `: ${rupees(dispute.deducted_amount - paise)}` : ""}.</p>}
          </div>
          <div>
            <label htmlFor={`${id}r`} className={label}>Reason (the owner sees this)</label>
            <input id={`${id}r`} value={reason} onChange={edit(setReason)} maxLength={300} className={field} />
          </div>
          <div>
            <label htmlFor={`${id}e`} className={label}>Evidence reference</label>
            <input id={`${id}e`} value={evidence} onChange={edit(setEvidence)} maxLength={300} placeholder="Email, ticket or bank memo number" className={field} />
          </div>
          <div>
            <label htmlFor={`${id}c`} className={label}>New authenticator code</label>
            <input id={`${id}c`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} className={field} />
          </div>
          <div className="flex items-end gap-2">
            <button type="submit" disabled={busy || !ready} className="rounded-lg bg-neutral-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {busy ? "Saving…" : "Record correction"}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={busy} className="rounded-lg px-4 py-2 text-sm text-neutral-600">Cancel</button>
          </div>
        </form>
      )}
      {message && <p role={message.ok ? "status" : "alert"} className={`mt-3 text-sm ${message.ok ? "text-emerald-700" : "text-red-600"}`}>{message.text}</p>}
    </section>
  )
}

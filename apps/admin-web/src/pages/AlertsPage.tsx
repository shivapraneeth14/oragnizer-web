import { useEffect, useState } from "react"
import { supabase } from "../supabase"
import AcceptRefundLossForm from "../components/AcceptRefundLossForm"

interface AdminAlert {
  id: string
  severity: "info" | "warning" | "critical"
  category: string
  title: string
  details: Record<string, unknown> | null
  status: "open" | "acknowledged" | "resolved"
  created_at: string
  resolved_at: string | null
}

type SeverityFilter = "all" | "critical" | "warning" | "info"
type StatusFilter = "all" | "open" | "acknowledged" | "resolved"

const SEVERITY_PILLS: Record<AdminAlert["severity"], { pill: string; dot: string; label: string }> = {
  critical: { pill: "bg-red-50 text-red-600", dot: "bg-red-500", label: "Critical" },
  warning: { pill: "bg-amber-50 text-amber-600", dot: "bg-amber-500", label: "Warning" },
  info: { pill: "bg-blue-50 text-blue-600", dot: "bg-blue-500", label: "Info" },
}

export default function AlertsPage() {
  const [alerts, setAlerts] = useState<AdminAlert[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [actionError, setActionError] = useState<string | null>(null)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [lossFor, setLossFor] = useState<AdminAlert | null>(null)

  const load = async () => {
    const { data, error: err } = await supabase
      .from("admin_alerts")
      .select("*")
      .order("created_at", { ascending: false })
    if (err) {
      setError(err.message)
    } else if (data) {
      setAlerts(data as AdminAlert[])
      setError(null)
    }
    setLoading(false)
  }

  useEffect(() => {
    load()
    const t = setInterval(load, 30000)
    return () => clearInterval(t)
  }, [])

  const updateStatus = async (a: AdminAlert, status: AdminAlert["status"]) => {
    setPendingId(a.id)
    const { error: err } = await supabase
      .from("admin_alerts")
      .update({ status })
      .eq("id", a.id)
    setPendingId(null)
    if (err) setError(err.message)
    else await load()
  }

  // A refund made on the Razorpay Dashboard: cancel the ticket here so the booking
  // and the ledger match. The server counts what Razorpay already sent.
  const canRecord = (a: AdminAlert) => a.status !== "resolved" && a.details?.action === "record_refund" && typeof a.details.payment_id === "string"
  const recordRefund = async (a: AdminAlert) => {
    if (!window.confirm("Cancel this ticket and record its refund? Money already refunded at Razorpay is counted; only an unpaid remainder is sent.")) return
    setPendingId(a.id)
    setActionError(null)
    const { data, error: err } = await supabase.functions.invoke("issue-refund", { body: { payment_id: a.details!.payment_id } })
    let message = data?.error as string | undefined
    if (err && !message) {
      const body = await (err as { context?: Response }).context?.clone().json().catch(() => null)
      message = body?.error ?? "The refund could not be recorded. Please try again."
    }
    setPendingId(null)
    if (message) setActionError(message)
    else await load()
  }

  const filtered = alerts.filter(
    (a) =>
      (severityFilter === "all" || a.severity === severityFilter) &&
      (statusFilter === "all" || a.status === statusFilter),
  )

  return (
    <div>
      <h3 className="text-xl font-semibold text-neutral-900">Alerts</h3>
      <p className="mt-2 text-sm text-neutral-500">
        Failures reported by background jobs — acknowledge while handling, resolve when fixed.
      </p>

      <div className="mt-6 flex flex-wrap items-center gap-2">
        {(["all", "critical", "warning", "info"] as SeverityFilter[]).map((s) => (
          <button
            key={s}
            onClick={() => setSeverityFilter(s)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              severityFilter === s
                ? "bg-cluvo-primary text-white"
                : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
            }`}
          >
            {s === "all" ? "All" : SEVERITY_PILLS[s as AdminAlert["severity"]].label}
          </button>
        ))}
        <span className="mx-2 hidden h-4 w-px bg-neutral-200 sm:block" />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          className="rounded-lg border border-neutral-200 bg-white px-3 py-1 text-xs font-medium text-neutral-600 focus:border-cluvo-primary focus:outline-none"
        >
          <option value="all">All statuses</option>
          <option value="open">Open</option>
          <option value="acknowledged">Acknowledged</option>
          <option value="resolved">Resolved</option>
        </select>
      </div>

      {actionError && (
        <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>
      )}

      {lossFor && (
        <AcceptRefundLossForm
          key={lossFor.id}
          razorpayPaymentId={String(lossFor.details?.razorpay_payment_id)}
          refunded={Number(lossFor.details?.refunded ?? 0)}
          onClose={() => setLossFor(null)}
          onDone={() => { setLossFor(null); void load() }}
        />
      )}

      {loading ? (
        <div className="flex items-center justify-center py-20">
          <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      ) : error ? (
        <div className="mt-6 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-600">
          Failed to load alerts: {error}
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-6 rounded-xl border border-neutral-200 bg-white p-8 text-center">
          <p className="text-sm text-neutral-500">
            {alerts.length === 0 ? "No alerts yet — all quiet." : "No alerts match this filter."}
          </p>
        </div>
      ) : (
        <>
          <div className="mt-6 space-y-3 md:hidden">
            {filtered.map((a) => {
              const sev = SEVERITY_PILLS[a.severity]
              return (
                <div key={a.id} className="rounded-xl border border-neutral-200 bg-white p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${sev.pill}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${sev.dot}`} />
                      {sev.label}
                    </span>
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        a.status === "resolved"
                          ? "bg-emerald-50 text-emerald-600"
                          : a.status === "acknowledged"
                            ? "bg-sky-50 text-sky-600"
                            : "bg-orange-50 text-orange-600"
                      }`}
                    >
                      {a.status}
                    </span>
                  </div>
                  <p className="mt-2 font-medium text-neutral-900 [overflow-wrap:anywhere]">{a.title}</p>
                  <span className="mt-1 inline-block rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-neutral-500">
                    {a.category}
                  </span>
                  {a.details && Object.keys(a.details).length > 0 && (
                    <details className="mt-1.5">
                      <summary className="cursor-pointer text-xs text-cluvo-primary hover:text-cluvo-primary-dark">
                        Details
                      </summary>
                      <pre className="mt-1.5 overflow-x-auto rounded-lg bg-neutral-50 p-2 text-xs text-neutral-600">
                        {JSON.stringify(a.details, null, 2)}
                      </pre>
                    </details>
                  )}
                  <p className="mt-2 text-xs text-neutral-400">
                    {new Date(a.created_at).toLocaleString()}
                    {a.resolved_at && ` · resolved ${new Date(a.resolved_at).toLocaleString()}`}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {a.status === "open" && (
                      <button
                        onClick={() => updateStatus(a, "acknowledged")}
                        disabled={pendingId === a.id}
                        className="flex-1 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100 disabled:opacity-50"
                      >
                        {pendingId === a.id ? "..." : "Acknowledge"}
                      </button>
                    )}
                    {canRecord(a) && (
                      <button
                        onClick={() => void recordRefund(a)}
                        disabled={pendingId === a.id}
                        className="flex-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        Cancel ticket and record
                      </button>
                    )}
                    {canRecord(a) && typeof a.details?.razorpay_payment_id === "string" && (
                      <button
                        onClick={() => setLossFor(a)}
                        disabled={pendingId === a.id}
                        className="flex-1 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100 disabled:opacity-50"
                      >
                        Keep ticket, Chigzo pays
                      </button>
                    )}
                    {a.status !== "resolved" && (
                      <button
                        onClick={() => updateStatus(a, "resolved")}
                        disabled={pendingId === a.id}
                        className="flex-1 rounded-lg bg-cluvo-primary px-2.5 py-1.5 text-xs font-medium text-white hover:bg-cluvo-primary-dark disabled:opacity-50"
                      >
                        {pendingId === a.id ? "..." : "Resolve"}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="mt-6 hidden overflow-x-auto rounded-xl border border-neutral-200 bg-white md:block">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200 bg-neutral-50">
                  <th className="px-4 py-3 font-medium text-neutral-600">Severity</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Alert</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Status</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Created</th>
                  <th className="px-4 py-3 font-medium text-neutral-600">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => {
                  const sev = SEVERITY_PILLS[a.severity]
                  return (
                    <tr key={a.id} className="border-b border-neutral-100 transition-colors hover:bg-neutral-50">
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${sev.pill}`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${sev.dot}`} />
                          {sev.label}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-neutral-900">{a.title}</p>
                        <span className="mt-0.5 inline-block rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-neutral-500">
                          {a.category}
                        </span>
                        {a.details && Object.keys(a.details).length > 0 && (
                          <details className="mt-1.5">
                            <summary className="cursor-pointer text-xs text-cluvo-primary hover:text-cluvo-primary-dark">
                              Details
                            </summary>
                            <pre className="mt-1.5 overflow-x-auto rounded-lg bg-neutral-50 p-2 text-xs text-neutral-600">
                              {JSON.stringify(a.details, null, 2)}
                            </pre>
                          </details>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            a.status === "resolved"
                              ? "bg-emerald-50 text-emerald-600"
                              : a.status === "acknowledged"
                                ? "bg-sky-50 text-sky-600"
                                : "bg-orange-50 text-orange-600"
                          }`}
                        >
                          {a.status}
                        </span>
                        {a.resolved_at && (
                          <p className="mt-1 text-xs text-neutral-400">
                            {new Date(a.resolved_at).toLocaleString()}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-neutral-600">{new Date(a.created_at).toLocaleString()}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-2">
                          {a.status === "open" && (
                            <button
                              onClick={() => updateStatus(a, "acknowledged")}
                              disabled={pendingId === a.id}
                              className="rounded-lg border border-neutral-300 px-2.5 py-1 text-xs font-medium text-neutral-600 hover:bg-neutral-100 disabled:opacity-50"
                            >
                              {pendingId === a.id ? "..." : "Acknowledge"}
                            </button>
                          )}
                          {canRecord(a) && (
                            <button
                              onClick={() => void recordRefund(a)}
                              disabled={pendingId === a.id}
                              className="rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                            >
                              Cancel ticket and record
                            </button>
                          )}
                          {canRecord(a) && typeof a.details?.razorpay_payment_id === "string" && (
                            <button
                              onClick={() => setLossFor(a)}
                              disabled={pendingId === a.id}
                              className="rounded-lg border border-neutral-300 px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100 disabled:opacity-50"
                            >
                              Keep ticket, Chigzo pays
                            </button>
                          )}
                          {a.status !== "resolved" && (
                            <button
                              onClick={() => updateStatus(a, "resolved")}
                              disabled={pendingId === a.id}
                              className="rounded-lg bg-cluvo-primary px-2.5 py-1 text-xs font-medium text-white hover:bg-cluvo-primary-dark disabled:opacity-50"
                            >
                              {pendingId === a.id ? "..." : "Resolve"}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
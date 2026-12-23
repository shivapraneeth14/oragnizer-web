import { useEffect, useMemo, useState } from "react"
import { platformFeeForTicket } from "shared"
import {
  couponDetail,
  couponOptions,
  listCoupons,
  saveCoupon,
  setCouponStatus,
  type CouponOptionCommunity,
  type CouponOptionEvent,
  type CouponRow,
  type CouponScope,
} from "../lib/coupons"

function inr(paise: number | null | undefined): string {
  const value = Number(paise ?? 0) / 100
  return value.toLocaleString("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: value % 1 === 0 ? 0 : 2 })
}

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusBadge(status: string) {
  const cls = status === "active" ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
    : status === "paused" ? "bg-amber-50 text-amber-800 ring-amber-200"
    : "bg-neutral-100 text-neutral-600 ring-neutral-200"
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ring-1 ${cls}`}>{status}</span>
}

type SavedScope = NonNullable<CouponRow["scopes"]>[number]

interface FormState {
  id: string | null
  code: string
  description: string
  discount_type: "percentage" | "flat"
  discount_value: string
  valid_from: string
  valid_until: string
  max_uses: string
  max_uses_per_user: string
  max_discount_amount: string
  min_ticket_amount: string
  status: "active" | "paused" | "archived"
  global: boolean
  communityIds: string[]
  eventIds: string[]
  locked: boolean
  // Event scopes that are no longer in the picker (ended or deleted). They are
  // shown and sent back unchanged, never dropped.
  keptScopes: SavedScope[]
  funding: "platform" | "organizer"
}

function blankForm(): FormState {
  return {
    id: null, code: "", description: "", discount_type: "percentage", discount_value: "10",
    valid_from: toLocalInput(new Date().toISOString()), valid_until: "",
    max_uses: "", max_uses_per_user: "", max_discount_amount: "", min_ticket_amount: "",
    status: "active", global: false, communityIds: [], eventIds: [], locked: false, keptScopes: [], funding: "platform",
  }
}

export default function CouponsPage() {
  const [coupons, setCoupons] = useState<CouponRow[]>([])
  const [communities, setCommunities] = useState<CouponOptionCommunity[]>([])
  const [events, setEvents] = useState<CouponOptionEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState("all")
  const [formOpen, setFormOpen] = useState(false)
  const [form, setForm] = useState<FormState>(blankForm)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof couponDetail>> | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const communityName = useMemo(() => new Map(communities.map((c) => [c.id, c.name])), [communities])
  const eventName = useMemo(() => new Map(events.map((e) => [e.id, e.title])), [events])

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const [list, opts] = await Promise.all([listCoupons(), couponOptions()])
      setCoupons(list.coupons)
      setCommunities(opts.communities)
      setEvents(opts.events)
    } catch (err) {
      setError(err instanceof Error ? err.message : "We could not load coupons. Please try again.")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  function openCreate() {
    setFormError(null)
    setForm(blankForm())
    setFormOpen(true)
  }

  function openEdit(coupon: CouponRow) {
    setFormError(null)
    const scopes = coupon.scopes ?? []
    setForm({
      id: coupon.id,
      code: coupon.code,
      description: coupon.description ?? "",
      discount_type: coupon.discount_type,
      discount_value: coupon.discount_type === "flat" ? String(Number(coupon.discount_value) / 100) : String(coupon.discount_value),
      valid_from: toLocalInput(coupon.valid_from),
      valid_until: toLocalInput(coupon.valid_until),
      max_uses: coupon.max_uses != null ? String(coupon.max_uses) : "",
      max_uses_per_user: coupon.max_uses_per_user != null ? String(coupon.max_uses_per_user) : "",
      max_discount_amount: coupon.max_discount_amount != null ? String(Number(coupon.max_discount_amount) / 100) : "",
      min_ticket_amount: coupon.min_ticket_amount ? String(Number(coupon.min_ticket_amount) / 100) : "",
      status: coupon.status,
      global: scopes.some((s) => s.scope_type === "global"),
      communityIds: scopes.filter((s) => s.scope_type === "community" && communityName.has(String(s.community_id))).map((s) => String(s.community_id)),
      eventIds: scopes.filter((s) => s.scope_type === "event" && eventName.has(String(s.event_id))).map((s) => String(s.event_id)),
      keptScopes: scopes.filter((s) => (s.scope_type === "event" && !eventName.has(String(s.event_id)))
        || (s.scope_type === "community" && !communityName.has(String(s.community_id)))),
      locked: coupon.first_reserved_at != null,
      funding: coupon.funding_source,
    })
    setFormOpen(true)
  }

  const filtered = coupons.filter((c) => {
    if (statusFilter !== "all" && c.status !== statusFilter) return false
    const q = search.trim().toLowerCase()
    if (!q) return true
    return c.code.toLowerCase().includes(q) || (c.description ?? "").toLowerCase().includes(q)
  })

  const totals = coupons.reduce((acc, c) => {
    acc.total += 1
    if (c.status === "active") acc.active += 1
    if (c.status === "paused") acc.paused += 1
    acc.used += (c.usage?.reserved ?? 0) + (c.usage?.redeemed ?? 0) + (c.usage?.refunded ?? 0)
    if (c.funding_source === "platform") acc.platform += 1
    acc.netPromo += Math.max(0, (c.promo?.promo_cost ?? 0) - (c.promo?.promo_reversed ?? 0))
    return acc
  }, { total: 0, active: 0, paused: 0, used: 0, platform: 0, netPromo: 0 })

  const selectedScopeCount = form.global ? 1 : form.communityIds.length + form.eventIds.length + form.keptScopes.length

  // Illustrative preview only; checkout always uses the server quote endpoint.
  const preview = useMemo(() => {
    const firstEvent = events.find((e) => form.eventIds.includes(e.id))
      ?? events.find((e) => form.communityIds.includes(e.community_id))
      ?? events[0]
    const base = firstEvent?.price ?? 50000
    const fee = platformFeeForTicket(base, 6, 0)
    const value = Number(form.discount_value || 0)
    let raw = form.discount_type === "percentage" ? Math.floor(base * Math.min(Math.max(value, 0), 100) / 100) : Math.round(value * 100)
    if (form.max_discount_amount) raw = Math.min(raw, Math.round(Number(form.max_discount_amount) * 100))
    // Razorpay cannot collect less than ₹1, so checkout reduces the discount to leave ₹1 to pay.
    const maxSafe = Math.min(base, base + fee.total - 100)
    const discount = Math.max(0, Math.min(raw, maxSafe))
    const customerTicket = base - discount
    const funding = form.id ? form.funding : "platform"
    return {
      eventTitle: firstEvent?.title ?? "Example ticket",
      base, discount, customerTicket, feeTotal: fee.total, feeNet: fee.net, gst: fee.gst,
      customerPays: customerTicket + fee.total,
      organizerShare: funding === "platform" ? base : customerTicket,
      promoCost: funding === "platform" ? discount : 0,
      platformNet: fee.net - (funding === "platform" ? discount : 0),
      valid: discount > 0 && base > 0,
    }
  }, [events, form])

  function toggleCommunity(id: string) {
    setForm((f) => ({
      ...f,
      communityIds: f.communityIds.includes(id) ? f.communityIds.filter((x) => x !== id) : [...f.communityIds, id],
      eventIds: f.communityIds.includes(id) ? f.eventIds : f.eventIds.filter((eid) => events.find((e) => e.id === eid)?.community_id !== id),
    }))
  }

  function toggleEvent(id: string) {
    setForm((f) => ({ ...f, eventIds: f.eventIds.includes(id) ? f.eventIds.filter((x) => x !== id) : [...f.eventIds, id] }))
  }

  async function submit(ev: React.FormEvent) {
    ev.preventDefault()
    setFormError(null)
    if (!form.code.trim()) return setFormError("Enter a coupon code.")
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(form.code.trim())) return setFormError("Code must be 3–32 characters using letters, numbers, hyphen or underscore.")
    const value = Number(form.discount_value)
    if (!Number.isFinite(value) || value <= 0) return setFormError("Discount value must be greater than zero.")
    if (form.discount_type === "percentage" && (value > 100 || !Number.isInteger(value))) return setFormError("Percentage discount must be a whole number between 1% and 100%.")
    if (!form.valid_from) return setFormError("Choose when this coupon starts.")
    if (form.valid_until && new Date(form.valid_until).getTime() <= new Date(form.valid_from).getTime()) return setFormError("Expiry must be later than the start time.")
    if (selectedScopeCount === 0) return setFormError("Select at least one community or event.")
    for (const field of [form.max_uses, form.max_uses_per_user, form.max_discount_amount]) {
      if (field !== "" && Number(field) <= 0) return setFormError("Usage and discount limits must be greater than zero when provided.")
    }
    if (form.min_ticket_amount !== "" && Number(form.min_ticket_amount) < 0) return setFormError("Minimum ticket amount cannot be negative.")

    const scopes: CouponScope[] = form.global
      ? [{ scope_type: "global", community_id: null, event_id: null }]
      : [
          ...form.communityIds.map((id) => ({ scope_type: "community" as const, community_id: id, event_id: null })),
          ...form.eventIds.map((id) => {
            const event = events.find((e) => e.id === id)
            return { scope_type: "event" as const, community_id: event?.community_id ?? null, event_id: id }
          }).filter((s) => s.community_id),
          ...form.keptScopes.map((s) => ({ scope_type: s.scope_type as CouponScope["scope_type"], community_id: s.community_id, event_id: s.event_id })),
        ]

    setSaving(true)
    try {
      await saveCoupon({
        coupon_id: form.id,
        coupon: {
          code: form.code.trim().toUpperCase(),
          description: form.description.trim() || null,
          discount_type: form.discount_type,
          discount_value: form.discount_type === "flat" ? Math.round(value * 100) : Math.round(value),
          valid_from: new Date(form.valid_from).toISOString(),
          valid_until: form.valid_until ? new Date(form.valid_until).toISOString() : null,
          max_uses: form.max_uses ? Number(form.max_uses) : null,
          max_uses_per_user: form.max_uses_per_user ? Number(form.max_uses_per_user) : null,
          max_discount_amount: form.max_discount_amount ? Math.round(Number(form.max_discount_amount) * 100) : null,
          min_ticket_amount: form.min_ticket_amount ? Math.round(Number(form.min_ticket_amount) * 100) : 0,
          status: form.status,
        },
        scopes,
      })
      setFormOpen(false)
      await load()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "The coupon could not be saved. Please check the details and try again.")
    } finally {
      setSaving(false)
    }
  }

  async function changeStatus(coupon: CouponRow, status: "active" | "paused" | "archived") {
    setActionError(null)
    setBusyId(coupon.id)
    try {
      await setCouponStatus(coupon.id, status)
      await load()
      if (detail?.coupon.id === coupon.id) setDetail(await couponDetail(coupon.id))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "The coupon status could not be changed.")
    } finally {
      setBusyId(null)
    }
  }

  async function openDetail(couponId: string) {
    setDetailLoading(true)
    setActionError(null)
    try {
      setDetail(await couponDetail(couponId))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Coupon details could not be loaded.")
    } finally {
      setDetailLoading(false)
    }
  }

  return (
    <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-cluvo-primary">Promotions</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-neutral-900">Coupons</h1>
          <p className="mt-1 max-w-2xl text-sm text-neutral-500">
            Platform-funded coupons protect the organizer’s payout. Organizer-funded coupons reduce the organizer’s ticket share. Discounts never reduce platform fees or GST.
          </p>
        </div>
        <button type="button" onClick={openCreate} className="inline-flex items-center justify-center rounded-xl bg-cluvo-primary px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:brightness-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary focus-visible:ring-offset-2">
          + Create platform coupon
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {[
          { label: "Total coupons", value: String(totals.total) },
          { label: "Active", value: String(totals.active) },
          { label: "Paused", value: String(totals.paused) },
          { label: "Reserved + used", value: String(totals.used) },
          { label: "Net platform promo spend", value: inr(totals.netPromo) },
        ].map((item) => (
          <div key={item.label} className="rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm">
            <p className="text-xs font-medium text-neutral-500">{item.label}</p>
            <p className="mt-1 text-2xl font-bold text-neutral-900">{item.value}</p>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
        <p className="font-semibold">How admin coupons are funded</p>
        <p className="mt-1 text-sky-800">Customers pay the discounted ticket plus platform fee and GST. The organizer still receives the full original ticket price; the difference is recorded as platform promotional cost.</p>
      </div>

      <div className="rounded-2xl border border-neutral-200 bg-white shadow-sm">
        <div className="flex flex-col gap-3 border-b border-neutral-100 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-1 flex-col gap-2 sm:flex-row">
            <label className="relative flex-1">
              <span className="sr-only">Search coupons</span>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code or description" className="w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none transition focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
            </label>
            <label>
              <span className="sr-only">Filter by status</span>
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-xl border border-neutral-200 bg-white px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15">
                <option value="all">All statuses</option>
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="archived">Archived</option>
              </select>
            </label>
          </div>
          <button type="button" onClick={() => void load()} disabled={loading} className="rounded-xl border border-neutral-200 px-3 py-2 text-sm font-medium text-neutral-700 transition hover:bg-neutral-50 disabled:opacity-50">Refresh</button>
        </div>

        {actionError && <div role="alert" className="mx-4 mt-4 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{actionError}</div>}
        {error && (
          <div role="alert" className="m-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            <p>{error}</p>
            <button type="button" onClick={() => void load()} className="mt-2 font-semibold underline">Try again</button>
          </div>
        )}

        {loading ? (
          <div className="space-y-3 p-4" aria-label="Loading coupons">
            {[0, 1, 2].map((i) => <div key={i} className="h-14 animate-pulse rounded-xl bg-neutral-100" />)}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-14 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-neutral-100 text-xl">🏷️</div>
            <h2 className="mt-3 text-sm font-semibold text-neutral-900">{coupons.length === 0 ? "No coupons yet" : "No coupons match your filters"}</h2>
            <p className="mt-1 max-w-sm text-sm text-neutral-500">{coupons.length === 0 ? "Create a platform-funded coupon for all events, selected communities, or specific events." : "Try a different search or status filter."}</p>
            {coupons.length === 0 && <button type="button" onClick={openCreate} className="mt-4 rounded-xl bg-cluvo-primary px-4 py-2 text-sm font-semibold text-white">Create your first coupon</button>}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-sm">
              <thead className="border-b border-neutral-100 bg-neutral-50/70 text-xs uppercase tracking-wide text-neutral-500">
                <tr>
                  <th className="px-4 py-3 font-semibold">Coupon</th>
                  <th className="px-4 py-3 font-semibold">Discount</th>
                  <th className="px-4 py-3 font-semibold">Scope</th>
                  <th className="px-4 py-3 font-semibold">Usage</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filtered.map((coupon) => {
                  const scopes = coupon.scopes ?? []
                  const scopeText = scopes.some((s) => s.scope_type === "global") ? "All events"
                    : `${scopes.filter((s) => s.scope_type === "community").length} communities · ${scopes.filter((s) => s.scope_type === "event").length} events`
                  const usage = coupon.usage ?? { reserved: 0, redeemed: 0, refunded: 0, released: 0 }
                  const used = usage.reserved + usage.redeemed + usage.refunded
                  return (
                    <tr key={coupon.id} className="align-top transition hover:bg-neutral-50/60">
                      <td className="px-4 py-3">
                        <button type="button" onClick={() => void openDetail(coupon.id)} className="text-left">
                          <span className="font-mono text-sm font-bold tracking-wide text-neutral-900">{coupon.code}</span>
                          {coupon.description && <span className="mt-0.5 block max-w-[240px] truncate text-xs text-neutral-500">{coupon.description}</span>}
                          <span className={`mt-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${coupon.funding_source === "platform" ? "bg-sky-50 text-sky-700" : "bg-violet-50 text-violet-700"}`}>{coupon.funding_source === "platform" ? "Platform funded" : "Organizer funded"}</span>
                        </button>
                      </td>
                      <td className="px-4 py-3 font-medium text-neutral-800">
                        {coupon.discount_type === "percentage" ? `${coupon.discount_value}%` : inr(coupon.discount_value)}
                        <span className="mt-0.5 block text-xs font-normal text-neutral-500">
                          {coupon.discount_type === "percentage" && coupon.max_discount_amount ? `Max ${inr(coupon.max_discount_amount)}` : "No extra cap"}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-neutral-600">
                        {scopeText}
                        <span className="mt-0.5 block text-neutral-400">{coupon.valid_until ? `Until ${new Date(coupon.valid_until).toLocaleDateString("en-IN")}` : "No expiry"}</span>
                      </td>
                      <td className="px-4 py-3 text-xs text-neutral-600">
                        <span className="font-semibold text-neutral-800">{used}{coupon.max_uses != null ? ` / ${coupon.max_uses}` : ""}</span>
                        <span className="mt-0.5 block text-neutral-400">{usage.reserved} reserved · {usage.redeemed} used</span>
                      </td>
                      <td className="px-4 py-3">{statusBadge(coupon.status)}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {/* CPN-6: the organizer owns these terms; Chigzo can only switch the coupon off. */}
                          {coupon.funding_source === "platform" && <button type="button" onClick={() => openEdit(coupon)} className="rounded-lg border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50">Edit</button>}
                          {coupon.status === "active" && <button type="button" disabled={busyId === coupon.id} onClick={() => void changeStatus(coupon, "paused")} className="rounded-lg border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50">Pause</button>}
                          {coupon.status === "paused" && coupon.funding_source === "platform" && <button type="button" disabled={busyId === coupon.id} onClick={() => void changeStatus(coupon, "active")} className="rounded-lg border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50">Resume</button>}
                          {coupon.status !== "archived" && <button type="button" disabled={busyId === coupon.id} onClick={() => { if (window.confirm(`Archive ${coupon.code}? Existing locked orders remain valid, but no new checkouts can use it.`)) void changeStatus(coupon, "archived") }} className="rounded-lg border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">Archive</button>}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {formOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="coupon-form-title">
          <form onSubmit={(e) => void submit(e)} className="flex max-h-[94vh] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-neutral-100 px-5 py-4">
              <div>
                <h2 id="coupon-form-title" className="text-lg font-bold text-neutral-900">{form.id ? "Edit coupon" : "Create platform coupon"}</h2>
                <p className="mt-0.5 text-xs text-neutral-500">{form.id && form.funding === "organizer" ? "This is an organizer-funded coupon. Its funding and ownership cannot be changed." : "Funding source is always platform-funded and cannot be changed."}</p>
              </div>
              <button type="button" onClick={() => setFormOpen(false)} disabled={saving} className="rounded-lg p-2 text-neutral-500 hover:bg-neutral-100" aria-label="Close">✕</button>
            </div>

            <div className="grid flex-1 gap-5 overflow-y-auto p-5 lg:grid-cols-[1.4fr_1fr]">
              <div className="space-y-5">
                {formError && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{formError}</div>}
                {form.locked && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    This coupon has been reserved before. Its code and scope are permanently locked. Existing locked orders keep their original pricing.
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Coupon code *</span>
                    <input value={form.code} disabled={form.locked} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase().replace(/\s+/g, "") })} placeholder="WELCOME10" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 font-mono text-sm uppercase outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15 disabled:bg-neutral-100 disabled:text-neutral-500" />
                  </label>
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Status</span>
                    <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as FormState["status"] })} className="mt-1 w-full rounded-xl border border-neutral-200 bg-white px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15">
                      <option value="active">Active</option>
                      <option value="paused">Paused</option>
                      {form.status === "archived" && <option value="archived">Archived</option>}
                    </select>
                  </label>
                </div>
                <label className="block">
                  <span className="text-xs font-semibold text-neutral-700">Internal description</span>
                  <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Diwali campaign — platform funded" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                </label>

                <fieldset className="rounded-xl border border-neutral-200 p-4">
                  <legend className="px-1 text-xs font-semibold text-neutral-700">Discount</legend>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="text-xs font-medium text-neutral-600">Type</span>
                      <select value={form.discount_type} onChange={(e) => setForm({ ...form, discount_type: e.target.value as FormState["discount_type"], discount_value: e.target.value === "percentage" ? "10" : "100" })} className="mt-1 w-full rounded-xl border border-neutral-200 bg-white px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15">
                        <option value="percentage">Percentage (1–100%)</option>
                        <option value="flat">Fixed amount (₹)</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-xs font-medium text-neutral-600">{form.discount_type === "percentage" ? "Percentage off" : "Amount off (₹)"}</span>
                      <input type="number" min={form.discount_type === "percentage" ? 1 : 1} max={form.discount_type === "percentage" ? 100 : undefined} step={form.discount_type === "flat" ? "0.01" : 1} value={form.discount_value} onChange={(e) => setForm({ ...form, discount_value: e.target.value })} className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                    </label>
                    <label className="block">
                      <span className="text-xs font-medium text-neutral-600">Maximum discount (₹, optional)</span>
                      <input type="number" min="1" step="0.01" value={form.max_discount_amount} onChange={(e) => setForm({ ...form, max_discount_amount: e.target.value })} placeholder="No cap" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                    </label>
                    <label className="block">
                      <span className="text-xs font-medium text-neutral-600">Minimum ticket price (₹, optional)</span>
                      <input type="number" min="0" step="0.01" value={form.min_ticket_amount} onChange={(e) => setForm({ ...form, min_ticket_amount: e.target.value })} placeholder="No minimum" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                    </label>
                  </div>
                  <p className="mt-3 text-xs text-neutral-500">A discount can cover the whole ticket price, but never the platform fee. If the total would fall below ₹1, the least Razorpay can collect, the discount is reduced so that ₹1 is paid.</p>
                </fieldset>

                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Starts at *</span>
                    <input type="datetime-local" required value={form.valid_from} onChange={(e) => setForm({ ...form, valid_from: e.target.value })} className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                  </label>
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Expires at (optional)</span>
                    <input type="datetime-local" value={form.valid_until} onChange={(e) => setForm({ ...form, valid_until: e.target.value })} className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                  </label>
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Total usage limit</span>
                    <input type="number" min="1" value={form.max_uses} onChange={(e) => setForm({ ...form, max_uses: e.target.value })} placeholder="Unlimited" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                  </label>
                  <label className="block">
                    <span className="text-xs font-semibold text-neutral-700">Limit per customer</span>
                    <input type="number" min="1" value={form.max_uses_per_user} onChange={(e) => setForm({ ...form, max_uses_per_user: e.target.value })} placeholder="Unlimited" className="mt-1 w-full rounded-xl border border-neutral-200 px-3 py-2 text-sm outline-none focus:border-cluvo-primary focus:ring-2 focus:ring-cluvo-primary/15" />
                  </label>
                </div>

                <fieldset className="rounded-xl border border-neutral-200 p-4">
                  <legend className="px-1 text-xs font-semibold text-neutral-700">Scope *</legend>
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg p-2 hover:bg-neutral-50">
                    <input type="checkbox" checked={form.global} disabled={form.locked} onChange={(e) => setForm({ ...form, global: e.target.checked, communityIds: [], eventIds: [] })} className="mt-0.5 accent-cluvo-primary" />
                    <span>
                      <span className="block text-sm font-medium text-neutral-800">All events on the platform</span>
                      <span className="block text-xs text-neutral-500">Global platform coupon</span>
                    </span>
                  </label>
                  {!form.global && (
                    <div className="mt-3 space-y-3">
                      <p className="text-xs font-medium text-neutral-500">Or choose communities and specific events</p>
                      {communities.length === 0 ? <p className="text-xs text-neutral-400">No communities available.</p> : (
                        <div className="max-h-64 space-y-2 overflow-y-auto rounded-xl border border-neutral-100 p-2">
                          {communities.map((community) => {
                            const communityEvents = events.filter((ev) => ev.community_id === community.id)
                            const checked = form.communityIds.includes(community.id)
                            return (
                              <div key={community.id} className="rounded-lg border border-neutral-100">
                                <label className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-neutral-50">
                                  <input type="checkbox" checked={checked} disabled={form.locked} onChange={() => toggleCommunity(community.id)} className="accent-cluvo-primary" />
                                  <span className="text-sm font-medium text-neutral-800">{community.name}</span>
                                  <span className="ml-auto text-[11px] text-neutral-400">Whole community</span>
                                </label>
                                {!checked && communityEvents.length > 0 && (
                                  <div className="border-t border-neutral-100 bg-neutral-50/40 py-1 pl-6">
                                    {communityEvents.map((event) => (
                                      <label key={event.id} className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-xs text-neutral-600 hover:text-neutral-900">
                                        <input type="checkbox" checked={form.eventIds.includes(event.id)} disabled={form.locked} onChange={() => toggleEvent(event.id)} className="accent-cluvo-primary" />
                                        <span className="truncate">{event.title}</span>
                                        <span className="ml-auto text-neutral-400">{inr(event.price)}</span>
                                      </label>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                  {form.keptScopes.length > 0 && (
                    <div className="mt-3 rounded-lg bg-neutral-50 p-2 text-xs text-neutral-600">
                      <p className="font-medium text-neutral-700">Also covers (cannot be changed here)</p>
                      <ul className="mt-1 list-disc pl-4">
                        {form.keptScopes.map((s) => (
                          <li key={s.event_id ?? s.community_id}>{s.event_title ?? s.community_name ?? "Removed event"}{s.event_deleted ? " (deleted)" : s.event_id ? " (ended or closed)" : ""}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </fieldset>
              </div>

              <aside className="space-y-3">
                <div className="sticky top-0 rounded-2xl border border-neutral-200 bg-neutral-50 p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-neutral-500">Illustrative preview</p>
                  <p className="mt-1 truncate text-sm font-semibold text-neutral-900">{preview.eventTitle}</p>
                  <dl className="mt-3 space-y-2 text-sm">
                    <div className="flex justify-between gap-2"><dt className="text-neutral-500">Original ticket</dt><dd>{inr(preview.base)}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-neutral-500">Platform fee</dt><dd>{inr(preview.feeTotal)}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-neutral-500">Coupon discount</dt><dd className="font-medium text-emerald-700">{preview.discount > 0 ? `− ${inr(preview.discount)}` : "—"}</dd></div>
                    <div className="flex justify-between gap-2 border-t border-neutral-200 pt-2 font-semibold"><dt>Customer pays</dt><dd>{inr(preview.customerPays)}</dd></div>
                    <div className="flex justify-between gap-2 border-t border-neutral-200 pt-2"><dt className="text-neutral-500">Organizer receives</dt><dd>{inr(preview.organizerShare)}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-neutral-500">Platform promo cost</dt><dd>{inr(preview.promoCost)}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-neutral-500">Platform net revenue</dt><dd className={preview.platformNet < 0 ? "font-semibold text-red-700" : "font-semibold text-neutral-900"}>{inr(preview.platformNet)}</dd></div>
                  </dl>
                  <p className="mt-3 text-[11px] leading-relaxed text-neutral-500">Estimate only. Final amounts are always calculated by the backend and locked when checkout starts.</p>
                </div>
              </aside>
            </div>

            <div className="flex flex-col-reverse gap-2 border-t border-neutral-100 px-5 py-4 sm:flex-row sm:justify-end">
              <button type="button" onClick={() => setFormOpen(false)} disabled={saving} className="rounded-xl border border-neutral-200 px-4 py-2.5 text-sm font-semibold text-neutral-700 hover:bg-neutral-50 disabled:opacity-50">Cancel</button>
              <button type="submit" disabled={saving} className="rounded-xl bg-cluvo-primary px-4 py-2.5 text-sm font-semibold text-white transition hover:brightness-95 disabled:opacity-60">{saving ? "Saving…" : form.id ? "Save changes" : "Create coupon"}</button>
            </div>
          </form>
        </div>
      )}

      {(detail || detailLoading) && (
        <div className="fixed inset-0 z-50 bg-black/40" role="dialog" aria-modal="true" aria-label="Coupon details">
          <button type="button" className="absolute inset-0 cursor-default" aria-label="Close details" onClick={() => setDetail(null)} />
          <aside className="absolute right-0 top-0 flex h-full w-full max-w-xl flex-col overflow-hidden bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-100 px-5 py-4">
              <h2 className="text-lg font-bold text-neutral-900">Coupon details</h2>
              <button type="button" onClick={() => setDetail(null)} className="rounded-lg p-2 text-neutral-500 hover:bg-neutral-100">✕</button>
            </div>
            <div className="flex-1 space-y-5 overflow-y-auto p-5">
              {detailLoading && !detail ? <p className="text-sm text-neutral-500">Loading coupon details…</p> : detail && (
                <>
                  <div>
                    <p className="font-mono text-xl font-bold">{detail.coupon.code}</p>
                    <p className="mt-1 text-sm text-neutral-500">{detail.coupon.description || "No description"}</p>
                    <div className="mt-2 flex gap-2">{statusBadge(detail.coupon.status)}<span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${detail.coupon.funding_source === "platform" ? "bg-sky-50 text-sky-700" : "bg-violet-50 text-violet-700"}`}>{detail.coupon.funding_source === "platform" ? "Platform funded" : "Organizer funded"}</span></div>
                  </div>
                  <div className="grid grid-cols-2 gap-3 rounded-xl bg-neutral-50 p-4 text-sm">
                    <div><p className="text-xs text-neutral-500">Discount</p><p className="font-semibold">{detail.coupon.discount_type === "percentage" ? `${detail.coupon.discount_value}%` : inr(detail.coupon.discount_value)}</p></div>
                    <div><p className="text-xs text-neutral-500">Expiry</p><p className="font-semibold">{detail.coupon.valid_until ? new Date(detail.coupon.valid_until).toLocaleString("en-IN") : "No expiry"}</p></div>
                    <div><p className="text-xs text-neutral-500">Code / scope</p><p className="font-semibold">{detail.coupon.first_reserved_at ? "Locked after reservation" : "Editable"}</p></div>
                    <div><p className="text-xs text-neutral-500">Limits</p><p className="font-semibold">{detail.coupon.max_uses ?? "∞"} total · {detail.coupon.max_uses_per_user ?? "∞"} / customer</p></div>
                  </div>
                  <section>
                    <h3 className="text-sm font-semibold text-neutral-900">Redemptions</h3>
                    {detail.redemptions.length === 0 ? <p className="mt-2 rounded-xl border border-dashed border-neutral-200 p-4 text-sm text-neutral-500">No reservations or redemptions yet.</p> : (
                      <div className="mt-2 overflow-hidden rounded-xl border border-neutral-200">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-neutral-50 text-neutral-500"><tr><th className="px-3 py-2">Status</th><th className="px-3 py-2">Discount</th><th className="px-3 py-2">Source</th><th className="px-3 py-2">Created</th></tr></thead>
                          <tbody className="divide-y divide-neutral-100">
                            {detail.redemptions.map((r) => (
                              <tr key={String(r.id)}>
                                <td className="px-3 py-2 font-medium capitalize">{String(r.status).replaceAll("_", " ")}</td>
                                <td className="px-3 py-2">{inr(Number(r.discount_amount ?? 0))}</td>
                                <td className="px-3 py-2 capitalize">{String(r.source ?? "live").replaceAll("_", " ")}</td>
                                <td className="px-3 py-2 text-neutral-500">{new Date(String(r.created_at)).toLocaleDateString("en-IN")}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                  <section>
                    <h3 className="text-sm font-semibold text-neutral-900">Audit history</h3>
                    {detail.audit.length === 0 ? <p className="mt-2 text-sm text-neutral-500">No audit entries recorded yet.</p> : (
                      <ul className="mt-2 space-y-2">
                        {detail.audit.map((a) => (
                          <li key={String(a.id)} className="rounded-xl border border-neutral-100 px-3 py-2 text-xs">
                            <p className="font-medium capitalize text-neutral-800">{String(a.action).replaceAll("_", " ")}</p>
                            <p className="mt-0.5 text-neutral-500">{new Date(String(a.created_at)).toLocaleString("en-IN")}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}

interface Props {
  total: number
  checkedIn: number
  loading: boolean
}

export default function StatsCards({ total, checkedIn, loading }: Props) {
  const remaining = total - checkedIn

  if (loading) {
    return (
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {[1, 2, 3].map(i => (
          <div key={i} className="chigzo-card animate-pulse p-3 sm:p-4">
            <div className="mb-2 h-4 w-16 rounded bg-neutral-100" />
            <div className="h-8 w-12 rounded bg-neutral-100" />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="grid grid-cols-3 gap-2 sm:gap-3">
      <div className="chigzo-card p-3 sm:p-4">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">Total</p>
        <p className="mt-1 font-display text-2xl font-bold text-neutral-800">{total}</p>
      </div>
      <div className="rounded-xl border border-green-200 bg-green-50 p-3 sm:p-4">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-green-700">Checked In</p>
        <p className="mt-1 font-display text-2xl font-bold text-green-800">{checkedIn}</p>
      </div>
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 sm:p-4">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-700">Remaining</p>
        <p className="mt-1 font-display text-2xl font-bold text-amber-800">{remaining}</p>
      </div>
    </div>
  )
}

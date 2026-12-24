// WAL rule 7 and LED rule 12: reads Razorpay's settlement report for every month
// that still has a payment on its way to the bank, and hands it to the database.
type Item = Record<string, unknown>
type Deps = {
  get(path: string): Promise<{ items?: Item[] }>
  save(items: Item[]): Promise<void>
}

const PAGE = 100
const MAX_PAGES = 20
const MAX_MONTHS = 6 // the oldest three and the newest three, so one lost payment cannot hide the rest

/** Calendar months, in India time, from `since` to now: the oldest first. */
export function monthsSince(since: string, now = Date.now()): Array<{ year: number; month: number }> {
  const ist = (ms: number) => new Date(ms + 5.5 * 3600_000)
  const from = ist(new Date(since).getTime()), to = ist(now)
  const out = []
  for (let n = from.getUTCFullYear() * 12 + from.getUTCMonth(); n <= to.getUTCFullYear() * 12 + to.getUTCMonth(); n++) {
    out.push({ year: Math.floor(n / 12), month: (n % 12) + 1 })
  }
  return out.length <= MAX_MONTHS ? out : [...out.slice(0, MAX_MONTHS / 2), ...out.slice(-MAX_MONTHS / 2)]
}

export async function importSettlements(since: string, deps: Deps, now = Date.now()): Promise<number> {
  let read = 0
  for (const { year, month } of monthsSince(since, now)) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await deps.get(`settlements/recon/combined?year=${year}&month=${String(month).padStart(2, "0")}&count=${PAGE}&skip=${page * PAGE}`)
      if (!Array.isArray(res?.items)) throw new Error("Razorpay gave no readable settlement report")
      if (res.items.length > 0) await deps.save(res.items)
      read += res.items.length
      if (res.items.length < PAGE) break
      if (page === MAX_PAGES - 1) throw new Error(`settlement report for ${year}-${month} is longer than ${PAGE * MAX_PAGES} rows`)
    }
  }
  return read
}

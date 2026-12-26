import { assertEquals, assertRejects } from "jsr:@std/assert"
import { importSettlements, monthsSince } from "../functions/_shared/settlements.ts"

Deno.test("settlements: months follow India time and cross the year", () => {
  assertEquals(monthsSince("2026-11-30T19:00:00Z", Date.parse("2027-01-05T00:00:00Z")), [{ year: 2026, month: 12 }, { year: 2027, month: 1 }])
  assertEquals(monthsSince("2026-01-10T00:00:00Z", Date.parse("2026-12-24T00:00:00Z")).map((m) => m.month), [1, 2, 3, 10, 11, 12])
})

Deno.test("settlements: every page is read and saved, and a bad answer is an error, not an empty report", async () => {
  const saved: number[] = [], paths: string[] = []
  const now = Date.parse("2026-12-24T00:00:00Z")
  const get = (p: string) => { paths.push(p); return Promise.resolve({ items: Array.from({ length: p.includes("skip=0") ? 100 : 7 }, () => ({})) }) }
  assertEquals(await importSettlements("2026-12-20T00:00:00Z", { get, save: (i) => { saved.push(i.length); return Promise.resolve() } }, now), 107)
  assertEquals(saved, [100, 7]); assertEquals(paths.length, 2)
  await assertRejects(() => importSettlements("2026-12-20T00:00:00Z", { get: () => Promise.resolve({}), save: () => Promise.resolve() }, now))
})

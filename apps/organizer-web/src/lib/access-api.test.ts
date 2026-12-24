import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchCheckInEvents } from "./access-api"

vi.mock("../supabase", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
}))

afterEach(() => vi.unstubAllGlobals())

describe("fetchCheckInEvents", () => {
  it("puts the running and soonest events first at the door", async () => {
    const events = ["2027-03-01T10:00:00Z", "2026-12-24T10:00:00Z", "2027-01-05T10:00:00Z"].map((start_date, i) => ({ id: `e${i}`, start_date }))
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ events }), { status: 200 })))
    expect((await fetchCheckInEvents("c1")).map((e) => e.id)).toEqual(["e1", "e2", "e0"])
  })
})

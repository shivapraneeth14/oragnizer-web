import { describe, it, expect, vi, beforeEach } from "vitest"
import { csvField, downloadGuestList, guestListCsv } from "./guest-list"

const fetchRecords = vi.hoisted(() => vi.fn())
vi.mock("./access-api", () => ({ fetchCheckInRecords: fetchRecords }))

const guest = (n: number, status = "confirmed") => ({
  id: `${String(n).padStart(8, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, attendee_name: `Guest ${String(n).padStart(3, "0")}`,
  email: "private@example.test", event_title: "Party", event_id: "e1", status,
})

describe("guest list download", () => {
  let saved: Blob | null
  let name = ""
  const text = () => new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.readAsText(saved!)
  })
  beforeEach(() => {
    saved = null
    fetchRecords.mockReset()
    URL.createObjectURL = vi.fn((b: Blob) => { saved = b; return "blob:x" }) as never
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { name = this.download })
  })

  it("holds every guest of the chosen event, beyond one page, without the email", async () => {
    const all = Array.from({ length: 230 }, (_, i) => guest(i, i < 3 ? "attended" : "confirmed"))
    fetchRecords.mockImplementation((_c: string, o: { offset: number; limit: number }) =>
      Promise.resolve({ rows: all.slice(o.offset, o.offset + o.limit), total: 230, checked_in: 3, matches: 230 }))
    await downloadGuestList("c1", { id: "e1", title: "New Year / Party" })
    const lines = (await text()).trim().split("\r\n")
    expect(lines).toHaveLength(231)
    expect(lines[0]).toBe('"Guest name","Ticket number","Status"')
    expect(lines[1]).toBe('"Guest 000","#00000000","Checked in"')
    expect(lines[230]).toBe('"Guest 229","#00000229","Not checked in"')
    expect(lines.join()).not.toContain("private@example.test")
    expect(fetchRecords.mock.calls.every(([c, o]) => c === "c1" && o.eventId === "e1" && !o.query)).toBe(true)
    expect(name).toBe("guest-list-new-year-party.csv")
  })

  it("starts again when a scan moves a guest between pages", async () => {
    const all = Array.from({ length: 150 }, (_, i) => guest(i))
    let calls = 0
    fetchRecords.mockImplementation((_c: string, o: { offset: number; limit: number }) => {
      // Before page two of the first pass, the last guest is scanned and moves to the front.
      if (++calls === 2) all.unshift({ ...all.pop()!, status: "attended" })
      return Promise.resolve({ rows: all.slice(o.offset, o.offset + o.limit), total: 150, checked_in: 0, matches: 150 })
    })
    await downloadGuestList("c1", { id: "e1", title: "Party" })
    expect(await text()).toContain('"Guest 149","#00000149","Checked in"')
  })

  it("refuses to save a list that never becomes complete", async () => {
    fetchRecords.mockResolvedValue({ rows: [guest(1)], total: 2, checked_in: 0, matches: 2 })
    await expect(downloadGuestList("c1", { id: "e1", title: "Party" })).rejects.toThrow(/Try again/)
    expect(saved).toBeNull()
  })

  it("neutralises names that a spreadsheet would run as a formula", () => {
    for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", " =1+1", "\t=1", "\r=1", "＝1+1"]) expect(csvField(bad)).toBe(`"'${bad}"`)
    expect(csvField('Asha "Ash" Rao, Jr')).toBe('"Asha ""Ash"" Rao, Jr"')
    expect(guestListCsv([{ ...guest(1), attendee_name: '=HYPERLINK("http://x")' }])).toContain(`"'=HYPERLINK(""http://x"")"`)
  })
})

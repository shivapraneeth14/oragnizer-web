import { fetchCheckInRecords, type CheckInAttendee, type CheckInEventData } from "./access-api"

const PAGE = 100 // the most the server returns at once
const TRIES = 3

/** Every guest of one event. Permission and event limits are checked by the server. */
async function fetchAllGuests(communityId: string, eventId: string): Promise<CheckInAttendee[]> {
  // The server lists the latest check-in first, so a scan during the download
  // moves people between pages. Start again until one pass is complete.
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const guests = new Map<string, CheckInAttendee>()
    for (let offset = 0; ; offset += PAGE) {
      const page = await fetchCheckInRecords(communityId, { eventId, offset, limit: PAGE })
      for (const row of page.rows) guests.set(row.id, row)
      if (page.rows.length > 0 && offset + page.rows.length < page.total) continue
      if (guests.size === page.total) return [...guests.values()]
      break
    }
  }
  throw new Error("The guest list changed while it was being downloaded. Try again.")
}

/** One CSV field. A leading ' stops spreadsheets from running a name as a formula. */
export function csvField(value: string): string {
  const safe = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/.test(value) ? `'${value}` : value
  return `"${safe.replace(/"/g, '""')}"`
}

/** Name, short ticket number and status only: no email or phone. */
export function guestListCsv(guests: CheckInAttendee[]): string {
  const rows = [...guests]
    .sort((a, b) => a.attendee_name.localeCompare(b.attendee_name))
    // The # is what the screen shows, and keeps 1234e567 from being read as a number.
    .map((g) => [g.attendee_name, `#${g.id.split("-")[0]}`, g.status === "attended" ? "Checked in" : "Not checked in"])
  return [["Guest name", "Ticket number", "Status"], ...rows].map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n"
}

export async function downloadGuestList(communityId: string, event: Pick<CheckInEventData, "id" | "title">): Promise<void> {
  const csv = guestListCsv(await fetchAllGuests(communityId, event.id))
  // The byte order mark makes Excel read names in Indian scripts correctly.
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }))
  const link = document.createElement("a")
  link.href = url
  link.download = `guest-list-${event.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "event"}.csv`
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

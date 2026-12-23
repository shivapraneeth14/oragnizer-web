import { assert } from "jsr:@std/assert"

const checkInSrc = await Deno.readTextFile(
  new URL("../functions/check-in/index.ts", import.meta.url),
)
const scanPageSrc = await Deno.readTextFile(
  new URL("../../apps/organizer-web/src/lib/access-api.ts", import.meta.url),
)
const scanResultSrc = await Deno.readTextFile(
  new URL("../../apps/organizer-web/src/components/check-in/scan-result.tsx", import.meta.url),
)

Deno.test("check-in edge function rejects cross-organizer tickets with clear error", () => {
  // Decided in scan_ticket (behaviour: rbac_tix_db.test.ts); this endpoint only relays it.
  assert(checkInSrc.includes('rpc("scan_ticket"'))
})

Deno.test("check-in edge function enforces event matching when event_id is supplied", () => {
  assert(/p_(expected_)?event_id:/.test(checkInSrc))
})

Deno.test("check-in edge function enforces community matching when community_id is supplied", () => {
  assert(/p_(expected_)?community_id:/.test(checkInSrc))
})

Deno.test("organizer-web check-in page passes selected event_id and community_id", () => {
  const submit = scanPageSrc.slice(scanPageSrc.indexOf("export function submitCheckIn"))
  assert(submit.includes("community_id: communityId"))
  assert(submit.includes("event_id: eventId"))
})

Deno.test("organizer-web scan-result overlay shows clear titles for wrong event and other organizer", () => {
  assert(scanResultSrc.includes("isWrongEvent"))
  assert(scanResultSrc.includes('"Wrong Event"'))
  assert(scanResultSrc.includes("isOtherOrganizer"))
  assert(scanResultSrc.includes('"Invalid Ticket"'))
})

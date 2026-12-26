// A sign-in lookup that fails to answer must not be reported as an invalid session.
import { assertEquals } from "jsr:@std/assert"
import { authUnavailable, lookupAuthUser } from "../functions/_shared/access-utils.ts"

const req = (token?: string) => new Request("http://x", { headers: token ? { Authorization: "Bearer " + token } : {} })
// deno-lint-ignore no-explicit-any
const client = (error: unknown, user: unknown = null) => ({ auth: { getUser: () => Promise.resolve({ data: { user }, error }) } }) as any

Deno.test("timeouts, server errors and rate limits are unavailable, not a bad token", () => {
  for (const status of [undefined, 0, 429, 500, 502, 504]) assertEquals(authUnavailable({ status }), true, String(status))
})

Deno.test("a refused token is not an outage", () => {
  for (const status of [400, 401, 403, 404]) assertEquals(authUnavailable({ status }), false, String(status))
  assertEquals(authUnavailable(null), false)
})

Deno.test("lookup keeps access refused in both cases", async () => {
  assertEquals(await lookupAuthUser(client({ status: 504 }), req("t")), { user: null, unavailable: true })
  assertEquals(await lookupAuthUser(client({ status: 403 }), req("t")), { user: null, unavailable: false })
  assertEquals(await lookupAuthUser(client(null), req()), { user: null, unavailable: false })
  assertEquals((await lookupAuthUser(client(null, { id: "u" }), req("t"))).user?.id, "u")
})

// The outage answer must come straight after the lookup and before the 401, so
// nothing else runs on an unchecked sign-in.
Deno.test("booking, check-in and portal functions answer 503 for an outage, before the 401", () => {
  for (const name of ["check-in", "check-in-data", "create-payment", "verify-payment", "quote-payment",
    "register-for-event", "cancel-registration", "cleanup-booking", "record-consent", "check-organizer"]) {
    const src = Deno.readTextFileSync(new URL(`../functions/${name}/index.ts`, import.meta.url))
    const lookup = src.search(/await (\w+\.auth\.getUser|lookupAuthUser)\(/)
    const after = src.slice(lookup).split("\n").slice(1).filter((l) => l.trim())
    assertEquals(/if \((unavailable|authUnavailable\((authError|userError|error)\))\) return .*AUTH_UNAVAILABLE_MESSAGE.*503/.test(after[0]), true, name)
    assertEquals(after.slice(1, 4).join(" ").includes("401"), true, name)
  }
})

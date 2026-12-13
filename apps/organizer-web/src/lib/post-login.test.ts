import { afterEach, describe, expect, it } from "vitest"
import { rememberPostLoginPath, takePostLoginPath } from "./post-login"

describe("post-login path", () => {
  afterEach(() => {
    sessionStorage.clear()
  })

  it("remembers and consumes a dashboard path", () => {
    rememberPostLoginPath("/dashboard/events")
    expect(takePostLoginPath()).toBe("/dashboard/events")
    // Consumed once.
    expect(takePostLoginPath()).toBe("/dashboard")
  })

  it("ignores non-dashboard paths", () => {
    rememberPostLoginPath("/privacy")
    expect(takePostLoginPath()).toBe("/dashboard")
  })

  it("falls back to the dashboard when nothing is stored", () => {
    expect(takePostLoginPath()).toBe("/dashboard")
  })
})

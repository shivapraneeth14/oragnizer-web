import { afterEach, describe, expect, it, vi } from "vitest"
import { env } from "../config"
import { shareBase } from "./share"

const DEVICES = {
  computer: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0 Safari/537.36",
  "Android phone": "Mozilla/5.0 (Linux; Android 15) Chrome/143.0 Mobile Safari/537.36",
  iPhone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1",
}

describe("shareBase", () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(Object.entries(DEVICES))("shares a website link from a %s", (_, userAgent) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent)
    expect(shareBase()).toBe(`${env.appUrl.replace(/\/$/, "")}/`)
    expect(shareBase()).toMatch(/^https?:\/\//)
  })
})

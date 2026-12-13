import { afterEach, describe, expect, it, vi } from "vitest"
import { copyText } from "./clipboard"

function setClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  })
}

describe("copyText", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    // @ts-expect-error test cleanup
    delete navigator.clipboard
    // @ts-expect-error test cleanup
    delete document.execCommand
  })

  it("uses the async clipboard API when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard(writeText)

    expect(await copyText("hello")).toBe(true)
    expect(writeText).toHaveBeenCalledWith("hello")
  })

  it("falls back to execCommand and reports success", async () => {
    setClipboard(vi.fn().mockRejectedValue(new Error("denied")))
    document.execCommand = vi.fn(() => true) as unknown as typeof document.execCommand

    expect(await copyText("hello")).toBe(true)
    expect(document.execCommand).toHaveBeenCalledWith("copy")
  })

  it("returns false when both paths fail", async () => {
    setClipboard(vi.fn().mockRejectedValue(new Error("denied")))
    document.execCommand = vi.fn(() => false) as unknown as typeof document.execCommand

    expect(await copyText("hello")).toBe(false)
  })
})

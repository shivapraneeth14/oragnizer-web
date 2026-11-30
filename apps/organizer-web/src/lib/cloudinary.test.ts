import { afterEach, describe, expect, it, vi } from "vitest"
import { CLOUDINARY_FOLDERS, uploadToCloudinary } from "./cloudinary"

class FakeXHR {
  static lastForm: FormData | null = null

  status = 200
  responseText = JSON.stringify({
    secure_url: "https://res.cloudinary.com/test-cloud/image/upload/chigzo/avatars/a.png",
  })
  upload = {}
  timeout = 0
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeout: (() => void) | null = null
  onabort: (() => void) | null = null

  open() {}
  abort() {}
  send(body: FormData) {
    FakeXHR.lastForm = body
    this.onload?.()
  }
}

const pngFile = () => {
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0,
  ])
  const file = new File([bytes], "avatar.png", { type: "image/png" })
  // jsdom's Blob.slice does not expose arrayBuffer(); the validator only needs
  // the first 16 bytes.
  Object.defineProperty(file, "slice", {
    value: () => ({ arrayBuffer: async () => bytes.buffer }),
  })
  return file
}

describe("Cloudinary upload folders", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    FakeXHR.lastForm = null
  })

  it("sends the requested folder with the upload", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)

    await uploadToCloudinary(pngFile(), { folder: CLOUDINARY_FOLDERS.AVATARS })

    expect(FakeXHR.lastForm?.get("folder")).toBe("chigzo/avatars")
    expect(FakeXHR.lastForm?.get("upload_preset")).toBe("test-preset")
  })

  it("does not send a folder when none is requested", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)

    await uploadToCloudinary(pngFile())

    expect(FakeXHR.lastForm?.get("folder")).toBeNull()
  })

  it("rejects an unsafe folder path", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)

    await expect(
      uploadToCloudinary(pngFile(), { folder: "chigzo/avatars?evil=1" }),
    ).rejects.toThrow("Invalid upload folder.")
    expect(FakeXHR.lastForm).toBeNull()
  })
})

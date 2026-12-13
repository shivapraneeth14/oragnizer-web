import { afterEach, describe, expect, it, vi } from "vitest"
import { CLOUDINARY_FOLDERS, cloudinaryImageUrl, uploadToCloudinary } from "./cloudinary"
import { supabase } from "../supabase"

class FakeXHR {
  static lastForm: FormData | null = null

  status = 200
  responseText = JSON.stringify({
    secure_url: "https://res.cloudinary.com/test-cloud/image/upload/chigzo/test/avatars/a.png",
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

function stubSignature(folder = "chigzo/test/avatars") {
  vi.spyOn(supabase.auth, "getSession").mockResolvedValue({
    data: { session: { access_token: "test-jwt" } },
    error: null,
  } as never)
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      cloudName: "test-cloud",
      apiKey: "test-api-key",
      uploadPreset: "chigzo_test_preset",
      folder,
      resourceType: "image",
      timestamp: "1700000000",
      signature: "test-signature",
    }),
    text: async () => "",
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

describe("cloudinaryImageUrl", () => {
  const base =
    "https://res.cloudinary.com/test-cloud/image/upload/v1700000000/chigzo/events/cover.jpg"

  it("adds modern format, auto quality and a width cap", () => {
    expect(cloudinaryImageUrl(base, { width: 600 })).toBe(
      "https://res.cloudinary.com/test-cloud/image/upload/f_auto,q_auto,w_600,c_limit/v1700000000/chigzo/events/cover.jpg",
    )
  })

  it("fills an exact box when requested", () => {
    expect(cloudinaryImageUrl(base, { width: 240, height: 160, crop: "fill" })).toBe(
      "https://res.cloudinary.com/test-cloud/image/upload/f_auto,q_auto,w_240,h_160,c_fill,g_auto/v1700000000/chigzo/events/cover.jpg",
    )
  })

  it("leaves non-Cloudinary URLs untouched", () => {
    const external = "https://example.supabase.co/storage/v1/object/public/banner.jpg"
    expect(cloudinaryImageUrl(external, { width: 200 })).toBe(external)
  })

  it("does not stack transformations on an already transformed URL", () => {
    const transformed = base.replace(
      "/image/upload/",
      "/image/upload/f_auto,q_auto,w_600/",
    )
    expect(cloudinaryImageUrl(transformed, { width: 300 })).toBe(transformed)
  })

  it("transforms video poster JPGs but not video files", () => {
    expect(
      cloudinaryImageUrl("https://res.cloudinary.com/c/video/upload/v1/a.jpg", { width: 600 }),
    ).toContain("/video/upload/f_auto,q_auto,w_600,c_limit/")
    expect(
      cloudinaryImageUrl("https://res.cloudinary.com/c/video/upload/v1/a.mp4", { width: 600 }),
    ).toBe("https://res.cloudinary.com/c/video/upload/v1/a.mp4")
  })
})

describe("signed Cloudinary upload", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    FakeXHR.lastForm = null
  })

  it("asks the backend for a signature and uses its folder/preset", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)
    const fetchMock = stubSignature()

    await uploadToCloudinary(pngFile(), { folder: CLOUDINARY_FOLDERS.AVATARS })

    const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)
    expect(body).toEqual({ purpose: "avatars", resourceType: "image" })
    expect(FakeXHR.lastForm?.get("folder")).toBe("chigzo/test/avatars")
    expect(FakeXHR.lastForm?.get("upload_preset")).toBe("chigzo_test_preset")
    expect(FakeXHR.lastForm?.get("signature")).toBe("test-signature")
  })

  it("requires a folder so the purpose is unambiguous", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)
    stubSignature()

    await expect(uploadToCloudinary(pngFile())).rejects.toThrow("Upload folder is required.")
    expect(FakeXHR.lastForm).toBeNull()
  })

  it("rejects an unsafe folder path", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR)
    stubSignature()

    await expect(
      uploadToCloudinary(pngFile(), { folder: "chigzo/avatars?evil=1" }),
    ).rejects.toThrow("Invalid upload folder.")
    expect(FakeXHR.lastForm).toBeNull()
  })
})

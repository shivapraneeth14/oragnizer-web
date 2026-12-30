import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import PhotoAdjust, { PHOTO_SHAPES, keepInFrame, scaleRange } from "./photo-adjust"
import EditProfile from "./settings/edit-profile"

const h = vi.hoisted(() => ({ upload: vi.fn(), updateBanner: vi.fn(), updateAvatar: vi.fn() }))
vi.mock("../lib/cloudinary", async (load) => ({ ...(await load<object>()), uploadToCloudinary: h.upload }))
vi.mock("../auth-context", () => ({ useAuth: () => ({ user: { email: "o@example.com" }, session: null }) }))
vi.mock("../access-context", () => ({ useOptionalAccess: () => ({ activeRelation: { community: { id: "c1" } } }) }))
vi.mock("../hooks/use-profile", () => {
  const state = {
    profile: null, community: null, saving: false, error: null, success: null, updateProfile: vi.fn(),
    updateCommunity: vi.fn(), clearMessages: vi.fn(), updateBanner: h.updateBanner, updateCommunityAvatar: h.updateAvatar,
  }
  return { useProfile: () => state }
})

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1])
const jpeg = () => {
  const file = new File([JPEG], "poster.jpg", { type: "image/jpeg" })
  // jsdom cannot read the bytes of a file.
  file.slice = () => ({ arrayBuffer: async () => JPEG.buffer }) as unknown as Blob
  return file
}
let size = { width: 3000, height: 2000 }
let opens = true
let blob: Blob | null = new Blob(["photo"], { type: "image/jpeg" })

beforeEach(() => {
  vi.clearAllMocks()
  size = { width: 3000, height: 2000 }
  opens = true
  blob = new Blob(["photo"], { type: "image/jpeg" })
  vi.stubGlobal("Image", class {
    onload?: () => void
    onerror?: () => void
    get naturalWidth() { return size.width }
    get naturalHeight() { return size.height }
    set src(_: string) { queueMicrotask(() => (opens ? this.onload : this.onerror)?.()) }
  })
  URL.createObjectURL = vi.fn(() => "blob:photo")
  URL.revokeObjectURL = vi.fn()
  const ctx = {
    drawImage: vi.fn(), fillRect: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(12 * 12 * 4).fill(255) }),
  }
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never)
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done) {
    savedSize = [this.width, this.height]
    done(blob)
  })
})
let savedSize: number[] = []
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

const open = (kind: "event" | "avatar" = "event") => {
  const calls = { onUse: vi.fn(), onCancel: vi.fn(), onError: vi.fn() }
  render(<PhotoAdjust file={jpeg()} kind={kind} {...calls} />)
  return calls
}

describe("photo placement", () => {
  const photos = [[900, 2000], [4000, 900], [1000, 1000], [120, 90], [12000, 9000]]
  it.each(photos)("fills the frame at first and fits the safe part when smallest (%i x %i)", (width, height) => {
    for (const shape of Object.values(PHOTO_SHAPES)) {
      const { min, start, max } = scaleRange({ width, height }, shape)
      expect(width * start).toBeGreaterThanOrEqual(shape.width - 0.01)
      expect(height * start).toBeGreaterThanOrEqual(shape.height - 0.01)
      expect(width * min).toBeLessThanOrEqual(shape.safe.width + 0.01)
      expect(height * min).toBeLessThanOrEqual(shape.safe.height + 0.01)
      if (shape.round) expect(Math.hypot(width, height) * min).toBeLessThanOrEqual(shape.width + 0.01)
      expect(min).toBeLessThan(start)
      expect(start).toBeLessThan(max)
    }
  })

  it("never leaves a gap beside a large photo and never pushes a small one out", () => {
    const shape = PHOTO_SHAPES.event
    const photo = { width: 1800, height: 2400 }
    expect(keepInFrame(photo, shape, { scale: 1, x: 500, y: -5000 })).toEqual({ scale: 1, x: 0, y: -600 })
    expect(keepInFrame(photo, shape, { scale: 0.25, x: 5000, y: 0 })).toEqual({ scale: 0.25, x: 675, y: 0 })
  })

  it("keeps the safe part visible on every screen", () => {
    for (const { width, height, safe, previews, round } of Object.values(PHOTO_SHAPES)) {
      if (round) continue
      for (const { ratio } of previews) {
        expect(Math.min(width, height * ratio)).toBeGreaterThanOrEqual(safe.width)
        expect(Math.min(height, width / ratio)).toBeGreaterThanOrEqual(safe.height)
      }
    }
  })
})

describe("PhotoAdjust", () => {
  it.each([["event", 1800, 1200], ["avatar", 800, 800]] as const)("saves the %s photo in the right size", async (kind, width, height) => {
    const { onUse } = open(kind)
    await userEvent.click(await screen.findByRole("button", { name: "Use photo" }))
    expect(savedSize).toEqual([width, height])
    expect(onUse).toHaveBeenCalledTimes(1)
    expect(onUse.mock.calls[0][0]).toMatchObject({ name: `${kind}.jpg`, type: "image/jpeg" })
  })

  it("cancels without giving a photo back", async () => {
    const { onUse, onCancel } = open()
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onUse).not.toHaveBeenCalled()
  })

  it("warns about a small photo until it is made smaller", async () => {
    size = { width: 600, height: 400 }
    open()
    expect(await screen.findByText(/may look blurry/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole("slider", { name: "Photo size" }), { target: { value: "0" } })
    expect(screen.queryByText(/may look blurry/)).not.toBeInTheDocument()
  })

  it("refuses a wrong file and a photo that does not open", async () => {
    const onError = vi.fn()
    const props = { kind: "event" as const, onUse: vi.fn(), onCancel: vi.fn(), onError }
    const { rerender } = render(<PhotoAdjust file={new File(["x"], "a.pdf", { type: "application/pdf" })} {...props} />)
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("Only JPEG")))
    opens = false
    rerender(<PhotoAdjust file={jpeg()} {...props} />)
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("could not be opened")))
    expect(screen.queryByRole("button", { name: "Use photo" })).not.toBeInTheDocument()
  })

  it("lets the organizer try again when the photo cannot be prepared", async () => {
    blob = null
    const { onUse } = open()
    await userEvent.click(await screen.findByRole("button", { name: "Use photo" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("try again")
    expect(screen.getByRole("button", { name: "Use photo" })).toBeEnabled()
    expect(onUse).not.toHaveBeenCalled()
  })
})

describe("Edit Profile photos", () => {
  const choose = (index: number) => {
    render(<EditProfile />)
    fireEvent.change(document.querySelectorAll('input[type="file"]')[index], { target: { files: [jpeg()] } })
  }

  it.each([
    ["banner", 0, "chigzo/communities/banners", h.updateBanner],
    ["avatar", 1, "chigzo/communities/logos", h.updateAvatar],
  ] as const)("uploads the adjusted %s only after Use photo", async (kind, index, folder, saved) => {
    h.upload.mockResolvedValue("https://res.cloudinary.com/demo/new.jpg")
    choose(index)
    const use = await screen.findByRole("button", { name: "Use photo" })
    expect(h.upload).not.toHaveBeenCalled()
    await userEvent.click(use)
    await waitFor(() => expect(saved).toHaveBeenCalledWith("https://res.cloudinary.com/demo/new.jpg"))
    expect(h.upload).toHaveBeenCalledWith(expect.objectContaining({ name: `${kind}.jpg` }), { folder, communityId: "c1" })
  })

  it("keeps the old photo after Cancel and shows an upload failure", async () => {
    h.upload.mockRejectedValue(new Error("No internet connection."))
    choose(0)
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }))
    expect(h.upload).not.toHaveBeenCalled()
    fireEvent.change(document.querySelectorAll('input[type="file"]')[0], { target: { files: [jpeg()] } })
    await userEvent.click(await screen.findByRole("button", { name: "Use photo" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("No internet connection.")
    expect(h.updateBanner).not.toHaveBeenCalled()
  })
})

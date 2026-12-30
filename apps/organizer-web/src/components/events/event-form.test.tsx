import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import EventForm from "./event-form"
import type { EventFormData } from "../../hooks/use-events"
import { composeDescription, parseDescription, toDatetimeLocal } from "../../hooks/use-events"

const { mockUploadImage, mockUploadVideo } = vi.hoisted(() => ({
  mockUploadImage: vi.fn(),
  mockUploadVideo: vi.fn(),
}))

vi.mock("../../lib/cloudinary", () => ({
  uploadToCloudinary: mockUploadImage,
  uploadVideoToCloudinary: mockUploadVideo,
  cloudinaryImageUrl: (url: string) => url,
  videoPosterUrl: (url: string) => url,
  UPLOAD_CANCELLED: "UPLOAD_CANCELLED",
  CLOUDINARY_FOLDERS: {
    EVENT_POSTERS: "chigzo/events/posters",
    EVENT_VIDEOS: "chigzo/events/videos",
  },
}))

// The window itself is exercised in photo-adjust.test.tsx.
vi.mock("../photo-adjust", () => ({
  WIDE_PHOTO_HINT: "Best size",
  default: ({ file, onUse, onCancel, onError }: { file: File; onUse: (f: File) => void; onCancel: () => void; onError: (m: string) => void }) => (
    <div>
      <button type="button" onClick={() => onUse(file)}>Use photo</button>
      <button type="button" onClick={onCancel}>Cancel photo</button>
      <button type="button" onClick={() => onError("This photo can't be used.")}>Break photo</button>
    </div>
  ),
}))

// The Google map itself is exercised in location-picker.test.tsx; here we only
// need the form wiring, so the picker is replaced by two deterministic buttons.
vi.mock("./location-picker", () => ({
  default: ({
    latitude,
    longitude,
    onPick,
    onAddress,
    onSelect,
  }: {
    latitude: string
    longitude: string
    onPick: (coords: { lat: number; lng: number }) => void
    onAddress: (address: string | null) => void
    onSelect: (place: { label: string; lat: number; lng: number; placeId?: string }) => void
  }) => (
    <div data-testid="location-picker" data-lat={latitude} data-lng={longitude}>
      <button
        type="button"
        onClick={() => {
          onPick({ lat: 12.9716, lng: 77.5946 })
          onAddress("MG Road, Bengaluru")
        }}
      >
        Drop test pin
      </button>
      <button
        type="button"
        onClick={() => onSelect({ label: "Chinnaswamy Stadium, Bengaluru", lat: 12.9788, lng: 77.5996, placeId: "place-1" })}
      >
        Pick test place
      </button>
    </div>
  ),
}))

describe("EventForm (Organizer Event Creation & Management)", () => {
  const mockOnSave = vi.fn().mockResolvedValue(undefined)
  const mockOnClose = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockUploadImage.mockResolvedValue("https://res.cloudinary.com/demo/image/upload/sample.jpg")
    mockUploadVideo.mockResolvedValue("https://res.cloudinary.com/demo/video/upload/sample.mp4")
  })

  it("renders event form inputs and defaults to draft status", () => {
    render(
      <EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />
    )

    expect(screen.getByPlaceholderText("Event title")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("0 = Free")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("Max attendees")).toBeInTheDocument()
    expect(screen.getByText("Create event")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Draft" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Published" })).toBeInTheDocument()
  })

  it("passes the event's saved coordinates to the location picker", () => {
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Rust Workshop", description: "", image_url: "", video_url: "",
      category: "Technology", start_date: futureStart, end_date: futureEnd,
      location: "MG Road", latitude: "12.9716", longitude: "77.5946",
      capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }

    render(<EventForm initial={initial} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const picker = screen.getByTestId("location-picker")
    expect(picker).toHaveAttribute("data-lat", "12.9716")
    expect(picker).toHaveAttribute("data-lng", "77.5946")
  })

  it("asks before rescheduling an event people have booked, and only then", async () => {
    const user = userEvent.setup()
    const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Concert", description: "A show", image_url: "", video_url: "", category: "Music", start_date: day(3), end_date: day(4),
      location: "Hall", latitude: "12.9", longitude: "77.6", capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }
    const { unmount } = render(<EventForm initial={initial} bookings={3} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)
    const save = () => user.click(screen.getByRole("button", { name: "Save changes" }))
    fireEvent.change(document.getElementById("event-start-date")!, { target: { value: day(3.5) } })
    await save(); expect(screen.getByRole("alertdialog")).toHaveFocus()
    await save() // a double click must not count as the answer
    expect(screen.getByRole("alertdialog")).toHaveTextContent("3 tickets stay valid")
    expect(screen.getByRole("alertdialog")).toHaveTextContent("refund of the ticket price")
    expect(mockOnSave).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Go back" })); expect(screen.queryByRole("alertdialog")).toBeNull()
    await save(); await user.click(screen.getByRole("button", { name: "Yes, reschedule" }))
    await waitFor(() => expect(mockOnSave).toHaveBeenCalledTimes(1))
    expect(mockOnSave).toHaveBeenCalledWith(expect.objectContaining({ start_date: day(3.5) }))
    unmount(); mockOnSave.mockClear()
    // Nobody booked, or the schedule is the same: no question.
    render(<EventForm initial={initial} bookings={3} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)
    await save(); await waitFor(() => expect(mockOnSave).toHaveBeenCalledTimes(1))
  })

  it("only lets a running event end later, and promises no refund", async () => {
    const at = (h: number) => toDatetimeLocal(new Date(Date.now() + h * 3600000).toISOString())
    const initial: EventFormData = {
      title: "Concert", description: "A show", image_url: "", video_url: "", category: "Music", start_date: at(-1), end_date: at(2),
      location: "Hall", latitude: "12.9", longitude: "77.6", capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }
    render(<EventForm initial={initial} bookings={3} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)
    expect(document.getElementById("event-start-date")).toBeDisabled()
    const end = document.getElementById("event-end-date")!, save = () => userEvent.click(screen.getByRole("button", { name: "Save changes" }))
    fireEvent.change(end, { target: { value: at(1) } }); await save()
    expect(screen.getByText(/can only be moved later/)).toBeTruthy(); expect(screen.queryByRole("alertdialog")).toBeNull()
    fireEvent.change(end, { target: { value: at(4) } }); await save()
    const ask = screen.getByRole("alertdialog")
    expect(ask).toHaveTextContent("Extend this event?"); expect(ask).toHaveTextContent("no right to a refund"); expect(ask).not.toHaveTextContent(/may cancel|earnings/)
    await userEvent.click(screen.getByRole("button", { name: "Yes, extend" }))
    await waitFor(() => expect(mockOnSave).toHaveBeenCalledWith(expect.objectContaining({ start_date: initial.start_date, end_date: at(4) })))
  })

  it("does not talk about refunds when a free event is rescheduled", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 16)
    render(<EventForm initial={{
      title: "Circle", description: "Songs", image_url: "", video_url: "", category: "Music", start_date: day(3), end_date: day(4),
      location: "Park", latitude: "12.9", longitude: "77.6", capacity: "4", price: "0", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }} bookings={1} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)
    fireEvent.change(document.getElementById("event-start-date")!, { target: { value: day(3.5) } })
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(screen.getByRole("alertdialog")).toHaveTextContent("1 ticket stays valid")
    expect(screen.getByRole("alertdialog")).not.toHaveTextContent(/refund|earnings/)
  })

  it("saves the exact coordinates of a selected place search result", async () => {
    const user = userEvent.setup()
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Cricket Final", description: "Final match of the season", image_url: "", video_url: "",
      category: "Sports & Fitness", start_date: futureStart, end_date: futureEnd,
      location: "", latitude: "", longitude: "",
      capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }

    render(<EventForm initial={initial} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    await user.click(screen.getByRole("button", { name: "Pick test place" }))
    expect(screen.getByDisplayValue("Chinnaswamy Stadium, Bengaluru")).toBeInTheDocument()
    expect(screen.getByTestId("location-picker")).toHaveAttribute("data-lat", "12.978800")
    expect(screen.getByTestId("location-picker")).toHaveAttribute("data-lng", "77.599600")

    await user.click(screen.getByRole("button", { name: "Save changes" }))

    await waitFor(() => {
      expect(mockOnSave).toHaveBeenCalledWith(
        expect.objectContaining({
          latitude: "12.978800",
          longitude: "77.599600",
          location: "Chinnaswamy Stadium, Bengaluru",
        }),
      )
    })
  })

  it("saves the exact coordinates of a dropped map pin", async () => {
    const user = userEvent.setup()
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Cricket Final", description: "Final match of the season", image_url: "", video_url: "",
      category: "Sports & Fitness", start_date: futureStart, end_date: futureEnd,
      location: "", latitude: "", longitude: "",
      capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }

    render(<EventForm initial={initial} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    await user.click(screen.getByRole("button", { name: "Drop test pin" }))
    expect(screen.getByTestId("location-picker")).toHaveAttribute("data-lat", "12.971600")
    expect(screen.getByTestId("location-picker")).toHaveAttribute("data-lng", "77.594600")

    await user.click(screen.getByRole("button", { name: "Save changes" }))

    await waitFor(() => {
      expect(mockOnSave).toHaveBeenCalledWith(
        expect.objectContaining({ latitude: "12.971600", longitude: "77.594600" }),
      )
    })
  })

  it("populates inputs with initial event data when editing", () => {
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)

    const initialData: EventFormData = {
      title: "Bangalore Rust Workshop",
      description: "Learn systems programming with Rust",
      start_date: futureStart,
      end_date: futureEnd,
      location: "MG Road, Bangalore",
      latitude: "12.9716",
      longitude: "77.5946",
      price: "499",
      capacity: "100",
      category: "Technology",
      status: "published",
      discussion_enabled: true,
      discussion_restricted: false,
      image_url: "https://res.cloudinary.com/demo/image/upload/sample.jpg",
      video_url: "",
    }

    render(
      <EventForm
        initial={initialData}
        saving={false}
        onSave={mockOnSave}
        onClose={mockOnClose}
      />
    )

    expect(screen.getByDisplayValue("Bangalore Rust Workshop")).toBeInTheDocument()
    expect(screen.getByDisplayValue("499")).toBeInTheDocument()
    expect(screen.getByDisplayValue("100")).toBeInTheDocument()
    expect(screen.getByText("Save changes")).toBeInTheDocument()
  })

  it("keeps description text that does not use the form's headings", () => {
    expect(parseDescription("Plain text only").about).toBe("Plain text only")
    const mixed = parseDescription("Intro line\n## Schedule\n6 pm start\n## Parking\nBehind the hall")
    expect(mixed.schedule).toBe("6 pm start")
    expect(composeDescription(mixed)).toContain("Intro line")
    expect(composeDescription(mixed)).toContain("Parking\nBehind the hall")
    expect(parseDescription(composeDescription(mixed))).toEqual(mixed)
  })

  it("prevents saving when title is empty or required fields are missing", async () => {
    const user = userEvent.setup()

    render(
      <EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />
    )

    const submitBtn = screen.getByRole("button", { name: "Create event" })
    expect(submitBtn).toBeDisabled() // disabled when title/category are empty
  })

  it("submits valid event data to onSave callback", async () => {
    const user = userEvent.setup()

    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)

    const initialWithLocation: EventFormData = {
      title: "",
      description: "A hands-on workshop",
      start_date: futureStart,
      end_date: futureEnd,
      location: "MG Road, Bangalore",
      latitude: "12.9716",
      longitude: "77.5946",
      price: "250",
      capacity: "50",
      category: "Technology",
      status: "published",
      discussion_enabled: true,
      discussion_restricted: false,
      image_url: "",
      video_url: "",
    }

    render(
      <EventForm
        initial={initialWithLocation}
        saving={false}
        onSave={mockOnSave}
        onClose={mockOnClose}
      />
    )

    const titleInput = screen.getByPlaceholderText("Event title")
    await user.type(titleInput, "Full-Stack Web Dev")

    const submitBtn = screen.getByRole("button", { name: "Save changes" })
    expect(submitBtn).toBeEnabled()
    await user.click(submitBtn)

    await waitFor(() => {
      expect(mockOnSave).toHaveBeenCalledTimes(1)
      expect(mockOnSave).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Full-Stack Web Dev",
          price: "250",
          capacity: "50",
          category: "Technology",
          status: "published",
        })
      )
    })
  })

  it("shows the app error for a past start date instead of relying on native validation", async () => {
    const user = userEvent.setup()
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Past Date Test", description: "", image_url: "", video_url: "",
      category: "Technology", start_date: futureStart, end_date: futureEnd,
      location: "MG Road, Bengaluru", latitude: "12.9716", longitude: "77.5946",
      capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }
    render(<EventForm initial={initial} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    fireEvent.change(document.getElementById("event-start-date")!, {
      target: { value: "2020-01-01T10:00" },
    })
    await user.click(screen.getByRole("button", { name: "Save changes" }))

    expect(await screen.findByText("Start date cannot be in the past")).toBeInTheDocument()
    expect(mockOnSave).not.toHaveBeenCalled()
  })

  it("only closes from the top close button, not from Cancel, backdrop or Escape", async () => {
    const user = userEvent.setup()

    render(
      <EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />
    )

    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument()
    const dialog = document.querySelector("dialog") as HTMLDialogElement
    fireEvent.click(dialog)
    fireEvent(dialog, new Event("cancel", { bubbles: false, cancelable: true }))
    expect(mockOnClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Close event form" }))
    expect(mockOnClose).toHaveBeenCalledTimes(1)
  })

  it("does not submit a half-filled form when Enter is pressed in a text field", async () => {
    const user = userEvent.setup()
    render(<EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const title = screen.getByPlaceholderText("Event title")
    await user.type(title, "Half filled event{Enter}")

    expect(mockOnSave).not.toHaveBeenCalled()
    expect(mockOnClose).not.toHaveBeenCalled()
  })

  it("shows a visible error when the photo upload fails", async () => {
    mockUploadImage.mockRejectedValueOnce(new Error("File is too large. Maximum size is 10 MB."))
    render(<EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(["x"], "poster.jpg", { type: "image/jpeg" })] } })
    fireEvent.click(screen.getByRole("button", { name: "Use photo" }))

    expect(await screen.findByText("File is too large. Maximum size is 10 MB.")).toBeInTheDocument()
    expect(mockUploadImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ folder: "chigzo/events/posters" }),
    )
  })

  it("uploads nothing before the photo is adjusted, after Cancel, or when it cannot be used", () => {
    render(<EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const choose = () => fireEvent.change(input, { target: { files: [new File(["x"], "poster.jpg", { type: "image/jpeg" })] } })

    choose()
    fireEvent.click(screen.getByRole("button", { name: "Cancel photo" }))
    expect(screen.queryByRole("button", { name: "Use photo" })).not.toBeInTheDocument()
    choose()
    fireEvent.click(screen.getByRole("button", { name: "Break photo" }))
    expect(screen.getByText("This photo can't be used.")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Use photo" })).not.toBeInTheDocument()
    expect(mockUploadImage).not.toHaveBeenCalled()
  })

  it("uploads the event video into the events/videos folder", async () => {
    render(<EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const inputs = document.querySelectorAll('input[type="file"]')
    fireEvent.change(inputs[1], {
      target: { files: [new File(["x"], "promo.mp4", { type: "video/mp4" })] },
    })

    await waitFor(() => {
      expect(mockUploadVideo).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ folder: "chigzo/events/videos" }),
      )
    })
  })

  it("shows photo progress and cancels an in-flight upload without showing an error", async () => {
    const user = userEvent.setup()
    mockUploadImage.mockImplementationOnce((_file: File, options: any) => {
      options.onProgress?.(50)
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("UPLOAD_CANCELLED")))
      })
    })
    render(<EventForm saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(["x"], "poster.jpg", { type: "image/jpeg" })] } })
    fireEvent.click(screen.getByRole("button", { name: "Use photo" }))

    expect(await screen.findByText("Uploading… 50%")).toBeInTheDocument()
    await user.click(screen.getAllByRole("button", { name: "Cancel" })[0])

    await waitFor(() => {
      expect(screen.queryByText("Uploading… 50%")).not.toBeInTheDocument()
    })
    expect(screen.queryByText("File is too large. Maximum size is 10 MB.")).not.toBeInTheDocument()
  })

  it("disables Save while a photo is uploading", async () => {
    mockUploadImage.mockImplementationOnce(() => new Promise(() => {}))
    const futureStart = new Date(Date.now() + 86400000).toISOString().slice(0, 16)
    const futureEnd = new Date(Date.now() + 90000000).toISOString().slice(0, 16)
    const initial: EventFormData = {
      title: "Full-Stack Web Dev", description: "", image_url: "", video_url: "",
      category: "Technology", start_date: futureStart, end_date: futureEnd,
      location: "MG Road", latitude: "12.9716", longitude: "77.5946",
      capacity: "50", price: "250", status: "published",
      discussion_enabled: false, discussion_restricted: false,
    }
    render(<EventForm initial={initial} saving={false} onSave={mockOnSave} onClose={mockOnClose} />)

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(["x"], "poster.jpg", { type: "image/jpeg" })] } })
    fireEvent.click(screen.getByRole("button", { name: "Use photo" }))

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    })
  })
})


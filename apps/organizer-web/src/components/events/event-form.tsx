import { useState, useRef, useEffect } from "react"
import { uploadToCloudinary, uploadVideoToCloudinary, cloudinaryImageUrl, videoPosterUrl, UPLOAD_CANCELLED, CLOUDINARY_FOLDERS } from "../../lib/cloudinary"
import LocationPicker from "./location-picker"
import type { LatLng, PlaceResult } from "../../lib/google-places"
import type { EventFormData, DescriptionFields } from "../../hooks/use-events"
import { emptyForm, composeDescription, parseDescription, emptyDescriptionFields, toDatetimeLocal } from "../../hooks/use-events"
import DropdownSelect from "../dropdown-select"
import Dialog from "../dialog"
import PhotoAdjust, { WIDE_PHOTO_HINT } from "../photo-adjust"

interface Props {
  initial?: EventFormData
  communityId?: string
  eventId?: string
  /** Confirmed bookings of a published event; changing its schedule asks first. */
  bookings?: number
  saving: boolean
  error?: string | null
  onSave: (data: EventFormData) => Promise<void>
  onClose: () => void
}

const eventCategories = [
  "Music", "Technology", "Comedy", "Workshops", "Wellness",
  "Art & Culture", "Sports & Fitness", "Food & Drink",
  "Business & Finance", "Education", "Social & Community", "Other",
]

const scheduleText = (local: string) =>
  new Date(local).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })

// The question opens under the Save button, outside the visible part of a long form.
const showQuestion = (el: HTMLDivElement | null) => {
  el?.scrollIntoView?.({ block: "center" })
  el?.focus({ preventScroll: true })
}

export default function EventForm({ initial, communityId, eventId, bookings = 0, saving, error, onSave, onClose }: Props) {
  const [form, setForm] = useState<EventFormData>(initial || emptyForm)
  const [uploading, setUploading] = useState(false)
  const [imageProgress, setImageProgress] = useState<number | null>(null)
  const [imageProcessing, setImageProcessing] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const [chosenPhoto, setChosenPhoto] = useState<File | null>(null)
  const [videoUploading, setVideoUploading] = useState(false)
  const [videoProgress, setVideoProgress] = useState<number | null>(null)
  const [videoProcessing, setVideoProcessing] = useState(false)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)
  const [errors, setErrors] = useState<{ start?: string; end?: string; location?: string; category?: string; description?: string }>({})
  const [descFields, setDescFields] = useState<DescriptionFields>(() =>
    initial?.description ? parseDescription(initial.description) : emptyDescriptionFields
  )
  const [askReschedule, setAskReschedule] = useState(false)
  // A running event keeps its start and can only end later. The database enforces it.
  const started = initial?.status === "published" && new Date(initial.start_date) <= new Date()
  const inputRef = useRef<HTMLInputElement>(null)
  const videoInputRef = useRef<HTMLInputElement>(null)
  const videoAbortRef = useRef<AbortController | null>(null)
  const imageAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    if (initial) {
      setForm(initial)
      setDescFields(initial.description ? parseDescription(initial.description) : emptyDescriptionFields)
    }
  }, [initial])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      videoAbortRef.current?.abort()
      imageAbortRef.current?.abort()
    }
  }, [])

  const update = <K extends keyof EventFormData>(key: K, value: EventFormData[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const handlePick = (p: LatLng) => {
    setErrors((prev) => ({ ...prev, location: undefined }))
    update("latitude", p.lat.toFixed(6))
    update("longitude", p.lng.toFixed(6))
    // Coordinates are stored in latitude/longitude — never as the readable
    // address. The address is filled in only when the lookup succeeds, so no
    // client ever renders "17.33422, 78.54469" as the venue.
    update("location", "")
    setLocating(true)
  }

  const handleAddress = (address: string | null) => {
    if (!mountedRef.current) return
    if (address) update("location", address)
    setLocating(false)
  }

  const handlePlaceSelected = (place: PlaceResult) => {
    setErrors((prev) => ({ ...prev, location: undefined }))
    update("latitude", place.lat.toFixed(6))
    update("longitude", place.lng.toFixed(6))
    update("location", place.label)
    setLocating(false)
  }

  const clearPin = () => {
    update("latitude", "")
    update("longitude", "")
    update("location", "")
  }

  const updateDesc = (key: keyof DescriptionFields, value: string) => {
    setDescFields((prev) => ({ ...prev, [key]: value }))
  }

  const abortImageUpload = () => {
    imageAbortRef.current?.abort()
    imageAbortRef.current = null
  }

  const choosePhoto = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setImageError(null)
    setChosenPhoto(file)
    e.target.value = ""
  }

  const uploadPhoto = async (file: File) => {
    setChosenPhoto(null)
    const controller = new AbortController()
    imageAbortRef.current = controller
    setImageError(null)
    setImageProgress(0)
    setImageProcessing(false)
    setUploading(true)
    try {
      const url = await uploadToCloudinary(file, {
        onProgress: (p) => { if (mountedRef.current) setImageProgress(p) },
        onProcessing: () => { if (mountedRef.current) setImageProcessing(true) },
        signal: controller.signal,
        folder: CLOUDINARY_FOLDERS.EVENT_POSTERS,
        communityId,
        eventId,
      })
      if (mountedRef.current) update("image_url", url)
    } catch (err) {
      if (err instanceof Error && err.message !== UPLOAD_CANCELLED && mountedRef.current) {
        setImageError(err.message)
      }
    } finally {
      imageAbortRef.current = null
      if (mountedRef.current) {
        setUploading(false)
        setImageProgress(null)
        setImageProcessing(false)
      }
    }
  }

  const removeImage = () => {
    abortImageUpload()
    setImageError(null)
    setImageProgress(null)
    setImageProcessing(false)
    setUploading(false)
    update("image_url", "")
  }

  const abortVideoUpload = () => {
    videoAbortRef.current?.abort()
    videoAbortRef.current = null
  }

  const handleVideoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const controller = new AbortController()
    videoAbortRef.current = controller
    setVideoError(null)
    setVideoProgress(0)
    setVideoProcessing(false)
    setVideoUploading(true)
    try {
      const url = await uploadVideoToCloudinary(file, {
        onProgress: (p) => { if (mountedRef.current) setVideoProgress(p) },
        onProcessing: () => { if (mountedRef.current) setVideoProcessing(true) },
        signal: controller.signal,
        folder: CLOUDINARY_FOLDERS.EVENT_VIDEOS,
        communityId,
        eventId,
      })
      if (mountedRef.current) update("video_url", url)
    } catch (err) {
      if (err instanceof Error && err.message !== UPLOAD_CANCELLED && mountedRef.current) {
        setVideoError(err.message)
      }
    } finally {
      videoAbortRef.current = null
      if (mountedRef.current) {
        setVideoUploading(false)
        setVideoProgress(null)
        setVideoProcessing(false)
      }
      e.target.value = ""
    }
  }

  const removeVideo = () => {
    abortVideoUpload()
    setVideoError(null)
    setVideoProgress(null)
    setVideoProcessing(false)
    setVideoUploading(false)
    update("video_url", "")
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.title.trim()) return

    const errs: typeof errors = {}
    if (!form.category) {
      errs.category = "Category is required"
    }
    if (!form.latitude || !form.longitude) {
      errs.location = "Drop a pin on the map for the event location"
    }
    // TIX-3: a published event needs a description and a venue; a draft may wait.
    if (form.status === "published") {
      if (!composeDescription(descFields).trim()) errs.description = "Add a description before publishing"
      if (!errs.location && !form.location.trim()) errs.location = "Venue address is required"
    }
    if (!form.start_date) {
      errs.start = "Start date is required"
    } else {
      const now = new Date()
      const start = new Date(form.start_date)
      const minTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes())
      const changed = !initial || form.start_date !== initial.start_date
      if (changed && start < minTime) {
        errs.start = "Start date cannot be in the past"
      }
    }
    if (!form.end_date) {
      errs.end = "End date is required"
    } else if (form.start_date && new Date(form.end_date) <= new Date(form.start_date)) {
      errs.end = "End date must be after start date"
    } else if (started && new Date(form.end_date) < new Date(initial!.end_date)) {
      errs.end = "This event has started, so its end time can only be moved later"
    }
    // The event started while this form was open.
    if (started && form.start_date !== initial!.start_date) {
      errs.start = "This event has started, so its start time can no longer be changed"
    }

    setErrors(errs)
    if (Object.keys(errs).length) return
    const moved = initial?.status === "published" && (form.start_date !== initial.start_date || form.end_date !== initial.end_date)
    if (moved && bookings > 0) {
      setAskReschedule(true)
      return
    }
    await save()
  }

  const save = async () => {
    setAskReschedule(false)
    await onSave({ ...form, description: composeDescription(descFields) })
  }

  // Long event form: Enter in a single-line field must not accidentally submit
  // a half-filled form. Enter on the explicit submit button still works.
  const handleFormKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Enter") return
    const target = e.target as HTMLElement
    if (target.tagName === "INPUT") {
      const type = (target as HTMLInputElement).type
      if (type !== "submit" && type !== "button") e.preventDefault()
    }
  }

  const isEditing = !!initial

  const handleClose = () => {
    abortVideoUpload()
    abortImageUpload()
    onClose()
  }

  return (
    <Dialog
      onClose={handleClose}
      labelledBy="event-form-title"
      backdrop="dim"
      dismissible={false}
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-neutral-200 bg-white shadow-[var(--shadow-strong)]">
        <div className="flex items-center justify-between border-b border-neutral-200 px-4 py-4 sm:px-6">
          <h3 id="event-form-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">
            {isEditing ? "Edit Event" : "Create Event"}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            className="rounded-lg p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600"
            aria-label="Close event form"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <form onSubmit={handleSubmit} onKeyDown={handleFormKeyDown} noValidate className="space-y-4 px-4 py-5 sm:px-6">
          {/* Image */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">Event Image</label>
            <input ref={inputRef} type="file" accept="image/*" onChange={choosePhoto} className="hidden" />
            <div className="flex items-center gap-3">
              <div className="relative flex h-20 w-32 items-center justify-center overflow-hidden rounded-lg border border-neutral-200 bg-neutral-50">
                {form.image_url ? (
                  <img
                    src={cloudinaryImageUrl(form.image_url, { width: 256, height: 160, crop: "fill" })}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span className="text-xs text-neutral-500">No image</span>
                )}
                {uploading && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/60">
                    <svg className="h-6 w-6 animate-spin text-white" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    <span className="text-[10px] font-medium text-white">
                      {imageProcessing ? "Processing…" : `${imageProgress ?? 0}%`}
                    </span>
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <button type="button" onClick={() => inputRef.current?.click()} disabled={uploading}
                  className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-50 disabled:opacity-50"
                >
                  {uploading
                    ? (imageProcessing ? "Processing…" : `Uploading… ${imageProgress ?? 0}%`)
                    : form.image_url ? "Change" : "Upload"}
                </button>
                {form.image_url && !uploading && (
                  <button type="button" onClick={removeImage}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-50"
                  >
                    Remove
                  </button>
                )}
                {uploading && (
                  <button type="button" onClick={abortImageUpload}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-neutral-500 hover:bg-neutral-50"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
            {imageError && <p className="mt-1.5 text-xs text-red-500">{imageError}</p>}
            <p className="mt-1 text-[11px] text-neutral-500">{WIDE_PHOTO_HINT}</p>
            <p className="mt-0.5 text-[11px] text-neutral-500">JPEG, PNG, WebP or GIF · up to 10 MB</p>
          </div>

          {/* Video (optional) */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">Event Video (optional)</label>
            <input
              ref={videoInputRef}
              type="file"
              accept="video/mp4,video/webm,video/quicktime,video/x-m4v,video/ogg"
              onChange={handleVideoUpload}
              className="hidden"
            />
            <div className="flex items-center gap-3">
              <div className="relative flex h-20 w-32 items-center justify-center overflow-hidden rounded-lg border border-neutral-200 bg-neutral-900">
                {form.video_url ? (
                  <>
                    <img
                      src={cloudinaryImageUrl(videoPosterUrl(form.video_url), { width: 256, height: 160, crop: "fill" })}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                      onError={(e) => { (e.target as HTMLImageElement).style.display = "none" }}
                    />
                    <div className="absolute inset-0 flex items-center justify-center">
                      <svg className="h-7 w-7 text-white/80" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    </div>
                  </>
                ) : (
                  <span className="text-xs text-neutral-500">No video</span>
                )}
                {videoUploading && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/60">
                    <svg className="h-6 w-6 animate-spin text-white" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    <span className="text-[10px] font-medium text-white">
                      {videoProcessing ? "Processing…" : `${videoProgress ?? 0}%`}
                    </span>
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <button type="button" onClick={() => videoInputRef.current?.click()} disabled={videoUploading}
                  className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-50 disabled:opacity-50"
                >
                  {videoUploading
                    ? (videoProcessing ? "Processing…" : `Uploading… ${videoProgress ?? 0}%`)
                    : form.video_url ? "Change" : "Upload"}
                </button>
                {form.video_url && !videoUploading && (
                  <button type="button" onClick={removeVideo}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-50"
                  >
                    Remove
                  </button>
                )}
                {videoUploading && (
                  <button type="button" onClick={removeVideo}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-neutral-500 hover:bg-neutral-50"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
            {videoError && <p className="mt-1.5 text-xs text-red-500">{videoError}</p>}
            <p className="mt-1 text-[11px] text-neutral-500">MP4, WebM, MOV, M4V or OGG · up to 100 MB · 4K max</p>
          </div>

          {/* Title */}
          <div>
            <label htmlFor="event-title" className="mb-1 block text-xs font-medium text-neutral-500">Title *</label>
            <input id="event-title" value={form.title} onChange={(e) => update("title", e.target.value)}
              placeholder="Event title"
              aria-required="true"
              className="chigzo-input"
            />
          </div>

          {/* Description */}
          <div className="space-y-3">
            <label className="mb-1 block text-xs font-medium text-neutral-500">Description</label>

            <div>
              <label htmlFor="event-description-about" className="mb-1 block text-xs text-neutral-500">About this event</label>
              <textarea id="event-description-about" value={descFields.about} onChange={(e) => updateDesc("about", e.target.value)}
                placeholder="What is this event about?" rows={2}
                className="chigzo-input resize-none"
              />
            </div>

            <div>
              <label htmlFor="event-description-highlights" className="mb-1 block text-xs text-neutral-500">What you'll get</label>
              <textarea id="event-description-highlights" value={descFields.highlights} onChange={(e) => updateDesc("highlights", e.target.value)}
                placeholder="Key takeaways, benefits, what attendees will gain…" rows={2}
                className="chigzo-input resize-none"
              />
            </div>

            <div>
              <label htmlFor="event-description-schedule" className="mb-1 block text-xs text-neutral-500">Schedule / Agenda</label>
              <textarea id="event-description-schedule" value={descFields.schedule} onChange={(e) => updateDesc("schedule", e.target.value)}
                placeholder="Timeline, session times, breaks…" rows={2}
                className="chigzo-input resize-none"
              />
            </div>

            <div>
              <label htmlFor="event-description-bring" className="mb-1 block text-xs text-neutral-500">What to bring <span className="text-neutral-300">(optional)</span></label>
              <textarea id="event-description-bring" value={descFields.bring} onChange={(e) => updateDesc("bring", e.target.value)}
                placeholder="Items attendees should bring…" rows={1}
                className="chigzo-input resize-none"
              />
            </div>

            <div>
              <label htmlFor="event-description-notes" className="mb-1 block text-xs text-neutral-500">Additional info <span className="text-neutral-300">(optional)</span></label>
              <textarea id="event-description-notes" value={descFields.notes} onChange={(e) => updateDesc("notes", e.target.value)}
                placeholder="Parking, dress code, refund policy, etc…" rows={1}
                className="chigzo-input resize-none"
              />
            </div>
            {errors.description && <p role="alert" className="mt-1 text-xs text-red-500">{errors.description}</p>}
          </div>

          {/* Start / End Date */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="event-start-date" className="mb-1 block text-xs font-medium text-neutral-500">Start *</label>
              <input id="event-start-date" type="datetime-local" value={form.start_date}
                aria-required="true"
                aria-invalid={Boolean(errors.start)}
                aria-describedby={errors.start ? "event-start-error" : undefined}
                onChange={(e) => { setErrors((p) => ({ ...p, start: undefined })); update("start_date", e.target.value) }}
                min={initial ? undefined : toDatetimeLocal(new Date().toISOString())}
                disabled={started && form.start_date === initial!.start_date}
                className={`w-full rounded-lg border px-3.5 py-2 text-sm outline-none transition focus:ring-1 focus:ring-cluvo-primary/20 ${
                  errors.start ? "border-red-400 focus:border-red-500" : "border-neutral-300 focus:border-cluvo-primary"
                } disabled:bg-neutral-100 disabled:text-neutral-500`}
              />
              {errors.start && <p id="event-start-error" className="mt-1 text-xs text-red-500">{errors.start}</p>}
            </div>
            <div>
              <label htmlFor="event-end-date" className="mb-1 block text-xs font-medium text-neutral-500">End *</label>
              <input id="event-end-date" type="datetime-local" value={form.end_date}
                aria-required="true"
                aria-invalid={Boolean(errors.end)}
                aria-describedby={errors.end ? "event-end-error" : undefined}
                onChange={(e) => { setErrors((p) => ({ ...p, end: undefined })); update("end_date", e.target.value) }}
                className={`w-full rounded-lg border px-3.5 py-2 text-sm outline-none transition focus:ring-1 focus:ring-cluvo-primary/20 ${
                  errors.end ? "border-red-400 focus:border-red-500" : "border-neutral-300 focus:border-cluvo-primary"
                }`}
              />
              {errors.end && <p id="event-end-error" className="mt-1 text-xs text-red-500">{errors.end}</p>}
            </div>
          </div>

          {started && <p className="text-xs text-neutral-500">This event has started. Its start time is fixed, but you can move the end time later.</p>}

          {/* Location pin */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">
              Location <span className="text-neutral-400">*</span>
            </label>
            <LocationPicker
              latitude={form.latitude}
              longitude={form.longitude}
              onPick={handlePick}
              onAddress={handleAddress}
              onSelect={handlePlaceSelected}
            />
            <p className="mb-2 mt-1 text-[10px] text-neutral-400">Place search by Google</p>
            {form.latitude && form.longitude ? (
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs text-neutral-500">
                  {Number(form.latitude).toFixed(5)}, {Number(form.longitude).toFixed(5)}
                </span>
                <button type="button" onClick={clearPin}
                  className="rounded-lg px-2 py-1 text-xs font-medium text-red-500 hover:bg-red-50"
                >
                  Remove pin
                </button>
              </div>
            ) : (
              <p className="mt-2 text-xs text-neutral-500">Click on the map to drop a pin.</p>
            )}
          </div>

          {/* Location (auto-filled from the pin, read-only) */}
          <div>
            <input value={form.location} readOnly tabIndex={-1} aria-label="Selected location"
              placeholder="Drop a pin on the map to set the location"
              className={`w-full cursor-not-allowed rounded-lg border px-3.5 py-2 text-sm outline-none ${
                errors.location
                  ? "border-red-400 bg-red-50/40 text-neutral-700"
                  : "border-neutral-200 bg-neutral-100 text-neutral-600"
              }`}
            />
            {errors.location ? (
              <p className="mt-1 text-xs text-red-500">{errors.location}</p>
            ) : (
              <p className="mt-1 text-xs text-neutral-500">
                {locating
                  ? "Looking up the address…"
                  : !form.location && form.latitude
                    ? "Address lookup unavailable — your pin location will still be saved."
                    : "Auto-filled from the map pin — move the pin to change it."}
              </p>
            )}
          </div>

          {/* Capacity / Price */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="event-capacity" className="mb-1 block text-xs font-medium text-neutral-500">Capacity</label>
              <input id="event-capacity" type="number" min="0" value={form.capacity}
                onChange={(e) => update("capacity", e.target.value)}
                placeholder="Max attendees"
                className="chigzo-input"
              />
            </div>
            <div>
              <label htmlFor="event-price" className="mb-1 block text-xs font-medium text-neutral-500">Price (₹)</label>
              <input id="event-price" type="number" min="0" step="0.01" value={form.price}
                onChange={(e) => update("price", e.target.value)}
                placeholder="0 = Free"
                className="chigzo-input"
              />
            </div>
          </div>

          {/* Category */}
          <div>
            <label htmlFor="event-category" className="mb-1 block text-xs font-medium text-neutral-500">Category</label>
            <DropdownSelect
              id="event-category"
              value={form.category}
              onChange={(v) => { setErrors((p) => ({ ...p, category: undefined })); update("category", v) }}
              options={eventCategories.map((c) => ({ value: c, label: c }))}
              placeholder="Select a category"
              readOnly
              emptyText="No matching category"
            />
            {errors.category && <p className="mt-1 text-xs text-red-500">{errors.category}</p>}
          </div>

          {/* Status */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">Status</label>
            <div className="flex gap-2">
              {(["draft", "published"] as const).map((s) => (
                <button key={s} type="button" onClick={() => update("status", s)}
                  className={`rounded-lg px-4 py-1.5 text-xs font-medium transition ${
                    form.status === s ? "bg-cluvo-primary text-white" : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
                  }`}
                >
                  {s.charAt(0).toUpperCase() + s.slice(1)}
                </button>
              ))}
            </div>
          </div>

          {/* Discussion */}
          <div>
            <label className="mb-2 block text-xs font-medium text-neutral-500">Discussion</label>
            <div className="space-y-2 rounded-lg border border-neutral-200 bg-white p-3">
              <label className="flex items-center gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.discussion_enabled}
                  onChange={(e) => update("discussion_enabled", e.target.checked)}
                  className="h-4 w-4 rounded border-neutral-300 text-blue-600 focus:ring-blue-500"
                />
                <span className="text-sm text-neutral-700">Enable Discussion</span>
              </label>
              {form.discussion_enabled && (
                <label className="flex items-center gap-3 cursor-pointer ml-6">
                  <input
                    type="checkbox"
                    checked={form.discussion_restricted}
                    onChange={(e) => update("discussion_restricted", e.target.checked)}
                    className="h-4 w-4 rounded border-neutral-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-sm text-neutral-700">Restrict to admins only</span>
                </label>
              )}
            </div>
          </div>

          {/* Actions */}
          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
              {error}
            </div>
          )}
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <button type="submit" disabled={saving || locating || uploading || videoUploading || !form.title.trim() || !form.category}
              className="chigzo-btn chigzo-btn-primary w-full disabled:opacity-50 sm:w-auto"
            >
              {saving ? "Saving..." : locating ? "Locating..." : isEditing ? "Save changes" : "Create event"}
            </button>
          </div>
          {askReschedule && (
            <div ref={showQuestion} tabIndex={-1} role="alertdialog" aria-labelledby="reschedule-title" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
              <p id="reschedule-title" className="font-semibold">{started ? "Extend this event?" : "Reschedule this event?"}</p>
              <p className="mt-1">
                {bookings === 1 ? "1 ticket stays" : `${bookings} tickets stay`} valid{started ? "" : " for the new date"}. Everyone who booked is told in the app{started ? ". An extension gives no right to a refund." : " and may cancel "}
                {started ? "" : Number(form.price) > 0
                  ? `for a refund of the ticket price until ${scheduleText(form.start_date)}. Those refunds come out of your earnings.`
                  : `until ${scheduleText(form.start_date)}.`}
              </p>
              <p className="mt-2 text-xs">Before: {scheduleText(initial!.start_date)} to {scheduleText(initial!.end_date)}<br />New: {scheduleText(form.start_date)} to {scheduleText(form.end_date)}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => void save()} disabled={saving} className="chigzo-btn chigzo-btn-primary disabled:opacity-50">{started ? "Yes, extend" : "Yes, reschedule"}</button>
                <button type="button" onClick={() => setAskReschedule(false)} className="rounded-lg px-4 py-2 text-sm font-medium text-neutral-600 hover:bg-neutral-100">Go back</button>
              </div>
            </div>
          )}
        </form>
        {chosenPhoto && (
          <PhotoAdjust
            file={chosenPhoto}
            kind="event"
            onUse={(photo) => void uploadPhoto(photo)}
            onCancel={() => setChosenPhoto(null)}
            onError={(message) => { setChosenPhoto(null); setImageError(message) }}
          />
        )}
      </div>
    </Dialog>
  )
}

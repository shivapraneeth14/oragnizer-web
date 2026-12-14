import { useState, useRef, useEffect } from "react"
import { MapContainer, TileLayer, Marker, useMap, useMapEvents } from "react-leaflet"
import L from "leaflet"
import "leaflet/dist/leaflet.css"
import type { LatLngLiteral } from "leaflet"
import { uploadToCloudinary, uploadVideoToCloudinary, cloudinaryImageUrl, videoPosterUrl, UPLOAD_CANCELLED, CLOUDINARY_FOLDERS } from "../../lib/cloudinary"
import { reverseGeocode, searchPlaces } from "../../lib/geocode"
import type { PlaceResult } from "../../lib/geocode"
import type { EventFormData, DescriptionFields } from "../../hooks/use-events"
import { emptyForm, composeDescription, parseDescription, emptyDescriptionFields, toDatetimeLocal } from "../../hooks/use-events"
import DropdownSelect from "../dropdown-select"
import Dialog from "../dialog"

interface Props {
  initial?: EventFormData
  saving: boolean
  error?: string | null
  onSave: (data: EventFormData) => Promise<void>
  onClose: () => void
}

const DEFAULT_CENTER: LatLngLiteral = { lat: 17.385, lng: 78.4867 }

const eventCategories = [
  "Music", "Technology", "Comedy", "Workshops", "Wellness",
  "Art & Culture", "Sports & Fitness", "Food & Drink",
  "Business & Finance", "Education", "Social & Community", "Other",
]

const pinIcon = L.divIcon({
  className: "",
  html: `<svg width="32" height="32" viewBox="0 0 24 24" fill="#183D35" xmlns="http://www.w3.org/2000/svg"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>`,
  iconSize: [32, 32],
  iconAnchor: [16, 32],
})

function MapClickHandler({ onPick }: { onPick: (p: LatLngLiteral) => void }) {
  useMapEvents({
    click(e) {
      onPick({ lat: e.latlng.lat, lng: e.latlng.lng })
    },
  })
  return null
}

interface FlyTarget {
  lat: number
  lng: number
  id: number
}

function MapFlyTo({ target }: { target: FlyTarget | null }) {
  const map = useMap()
  useEffect(() => {
    if (!target) return
    map.flyTo([target.lat, target.lng], 16)
  }, [map, target])
  return null
}

/**
 * Keep Leaflet in step with the dialog.
 *
 * The map mounts while the dialog is still laying out, so Leaflet can measure a
 * partial width and fetch a single tile column — the rest of the map then stays
 * blank even after the dialog finishes opening. Re-measure on the next frame and
 * whenever the container resizes.
 */
function MapResizeHandler() {
  const map = useMap()
  useEffect(() => {
    // Tests render the form with a stubbed map instance.
    const container = map.getContainer?.()
    if (!container || typeof map.invalidateSize !== "function") return
    const sync = () => map.invalidateSize({ pan: false })
    const frame = requestAnimationFrame(sync)
    const observer = new ResizeObserver(sync)
    observer.observe(container)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [map])
  return null
}

function parseCoord(value: string): number | null {
  if (!value.trim()) return null
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : null
}

export default function EventForm({ initial, saving, error, onSave, onClose }: Props) {
  const [form, setForm] = useState<EventFormData>(initial || emptyForm)
  const [uploading, setUploading] = useState(false)
  const [imageProgress, setImageProgress] = useState<number | null>(null)
  const [imageProcessing, setImageProcessing] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const [videoUploading, setVideoUploading] = useState(false)
  const [videoProgress, setVideoProgress] = useState<number | null>(null)
  const [videoProcessing, setVideoProcessing] = useState(false)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)
  const [errors, setErrors] = useState<{ start?: string; end?: string; location?: string; category?: string }>({})
  const [descFields, setDescFields] = useState<DescriptionFields>(() =>
    initial?.description ? parseDescription(initial.description) : emptyDescriptionFields
  )
  const inputRef = useRef<HTMLInputElement>(null)
  const videoInputRef = useRef<HTMLInputElement>(null)
  const videoAbortRef = useRef<AbortController | null>(null)
  const imageAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const [placeQuery, setPlaceQuery] = useState("")
  const [placeResults, setPlaceResults] = useState<PlaceResult[]>([])
  const [placeSearching, setPlaceSearching] = useState(false)
  const [placeOpen, setPlaceOpen] = useState(false)
  const [flyTarget, setFlyTarget] = useState<FlyTarget | null>(null)
  const searchSeq = useRef(0)

  const initialCenter: LatLngLiteral = (() => {
    const lat = initial ? parseCoord(initial.latitude) : null
    const lng = initial ? parseCoord(initial.longitude) : null
    return lat != null && lng != null ? { lat, lng } : DEFAULT_CENTER
  })()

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

  useEffect(() => {
    const q = placeQuery.trim()
    if (q.length < 3) {
      setPlaceResults([])
      setPlaceSearching(false)
      return
    }
    setPlaceSearching(true)
    const timer = setTimeout(async () => {
      const seq = ++searchSeq.current
      const results = await searchPlaces(q)
      if (!mountedRef.current || seq !== searchSeq.current) return
      setPlaceResults(results)
      setPlaceSearching(false)
      setPlaceOpen(true)
    }, 450)
    return () => clearTimeout(timer)
  }, [placeQuery])

  const update = <K extends keyof EventFormData>(key: K, value: EventFormData[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const handlePick = async (p: LatLngLiteral) => {
    const lat = p.lat.toFixed(6)
    const lng = p.lng.toFixed(6)
    setErrors((prev) => ({ ...prev, location: undefined }))
    update("latitude", lat)
    update("longitude", lng)
    // Coordinates are stored in latitude/longitude — never as the readable
    // address. The address is filled in only when the lookup succeeds, so no
    // client ever renders "17.33422, 78.54469" as the venue.
    update("location", "")
    setLocating(true)
    const address = await reverseGeocode(p.lat, p.lng)
    if (!mountedRef.current) return
    if (address) update("location", address)
    setLocating(false)
  }

  const clearPin = () => {
    update("latitude", "")
    update("longitude", "")
    update("location", "")
    setPlaceQuery("")
    setPlaceResults([])
    setPlaceOpen(false)
  }

  const selectPlace = (p: PlaceResult) => {
    setPlaceQuery("")
    setPlaceResults([])
    setPlaceOpen(false)
    setFlyTarget({ lat: p.lat, lng: p.lng, id: Date.now() })
    void handlePick({ lat: p.lat, lng: p.lng })
  }

  const updateDesc = (key: keyof DescriptionFields, value: string) => {
    setDescFields((prev) => ({ ...prev, [key]: value }))
  }

  const abortImageUpload = () => {
    imageAbortRef.current?.abort()
    imageAbortRef.current = null
  }

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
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
      e.target.value = ""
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
    }

    setErrors(errs)
    if (Object.keys(errs).length) return
    await onSave({ ...form, description: composeDescription(descFields) })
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
      dismissible={!placeOpen}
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

        <form onSubmit={handleSubmit} className="space-y-4 px-4 py-5 sm:px-6">
          {/* Image */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">Event Image</label>
            <input ref={inputRef} type="file" accept="image/*" onChange={handleImageUpload} className="hidden" />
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
            <p className="mt-1 text-[11px] text-neutral-500">JPEG, PNG, WebP or GIF · up to 10 MB</p>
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
                className={`w-full rounded-lg border px-3.5 py-2 text-sm outline-none transition focus:ring-1 focus:ring-cluvo-primary/20 ${
                  errors.start ? "border-red-400 focus:border-red-500" : "border-neutral-300 focus:border-cluvo-primary"
                }`}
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

          {/* Location pin */}
          <div>
            <label className="mb-1 block text-xs font-medium text-neutral-500">
              Location <span className="text-neutral-400">*</span>
            </label>
            <div className="relative z-20 mb-2">
              <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-400"
                viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.3-4.3" />
              </svg>
              <input
                type="text"
                value={placeQuery}
                onChange={(e) => { setPlaceQuery(e.target.value); setPlaceOpen(true) }}
                onFocus={() => { if (placeResults.length) setPlaceOpen(true) }}
                onBlur={() => setTimeout(() => { if (mountedRef.current) setPlaceOpen(false) }, 150)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && placeResults.length) { e.preventDefault(); selectPlace(placeResults[0]) }
                  if (e.key === "Escape") setPlaceOpen(false)
                }}
                placeholder="Search a place or address…"
                aria-label="Search for a venue or address"
                className="w-full rounded-lg border border-neutral-300 py-2 pl-9 pr-3 text-sm outline-none transition focus:border-cluvo-primary focus:ring-1 focus:ring-cluvo-primary/20"
              />
              {placeOpen && (placeSearching || placeQuery.trim().length >= 3) && (
                <div className="absolute z-[1100] mt-1 w-full overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-lg">
                  {placeSearching ? (
                    <p className="px-3 py-2 text-xs text-neutral-500">Searching…</p>
                  ) : placeResults.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-neutral-500">No matches found.</p>
                  ) : (
                    placeResults.map((p, i) => (
                      <button key={`${p.lat}-${p.lng}-${i}`} type="button" onClick={() => selectPlace(p)}
                        className="block w-full truncate px-3 py-2 text-left text-xs text-neutral-700 hover:bg-neutral-50"
                      >
                        {p.label}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <p className="mb-2 -mt-1 text-[10px] text-neutral-400">
              Place search by{" "}
              <a href="https://locationiq.com" target="_blank" rel="noopener noreferrer" className="underline hover:text-neutral-600">
                LocationIQ
              </a>
            </p>
            <div className="relative z-0 h-56 overflow-hidden rounded-lg border border-neutral-200">
              <MapContainer
                center={initialCenter}
                zoom={initial ? 15 : 12}
                scrollWheelZoom
                style={{ height: "100%", width: "100%" }}
              >
                {/* Fewer requests to the free tile server: no off-screen tile
                    buffer, and no tile reloads while a zoom animation runs. */}
                <TileLayer
                  url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                  attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                  maxZoom={19}
                  keepBuffer={0}
                  updateWhenZooming={false}
                />
                <MapClickHandler onPick={handlePick} />
                <MapFlyTo target={flyTarget} />
                <MapResizeHandler />
                {form.latitude && form.longitude && (
                  <Marker position={{ lat: parseCoord(form.latitude)!, lng: parseCoord(form.longitude)! }} icon={pinIcon} />
                )}
              </MapContainer>
            </div>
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
            <button type="button" onClick={handleClose}
              className="chigzo-btn chigzo-btn-outline w-full sm:w-auto"
            >
              Cancel
            </button>
            <button type="submit" disabled={saving || locating || uploading || videoUploading || !form.title.trim() || !form.category}
              className="chigzo-btn chigzo-btn-primary w-full disabled:opacity-50 sm:w-auto"
            >
              {saving ? "Saving..." : locating ? "Locating..." : isEditing ? "Save changes" : "Create event"}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  )
}

import { useState, useEffect, useRef, useCallback } from "react"
import { supabase } from "../../supabase"
import { uploadToCloudinary, uploadVideoToCloudinary, cloudinaryImageUrl, videoPosterUrl, UPLOAD_CANCELLED, CLOUDINARY_FOLDERS } from "../../lib/cloudinary"
import { fetchAllRows } from "../../lib/fetch-all"
import DropdownSelect from "../dropdown-select"
import VideoPreviewModal from "./video-preview-modal"

interface MediaItem {
  id: string
  mediable_type: "community" | "event"
  url: string
  thumbnail_url: string | null
  type: "image" | "video"
  sort_order: number
  caption: string | null
}

interface Props {
  communityId: string | undefined
}

export default function MediaSection({ communityId }: Props) {
  const [communityMedia, setCommunityMedia] = useState<MediaItem[]>([])
  const [eventMedia, setEventMedia] = useState<MediaItem[]>([])
  const [selectedEventId, setSelectedEventId] = useState<string>("")
  const [uploading, setUploading] = useState(false)
  const [uploadTarget, setUploadTarget] = useState<"community" | "event">("community")
  const [uploadType, setUploadType] = useState<"image" | "video">("image")
  const [communityMediaLoading, setCommunityMediaLoading] = useState(true)
  const [eventMediaLoading, setEventMediaLoading] = useState(false)
  const [communityMediaError, setCommunityMediaError] = useState<string | null>(null)
  const [eventMediaError, setEventMediaError] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [communityLoaded, setCommunityLoaded] = useState(0)
  const [eventLoaded, setEventLoaded] = useState(0)
  const [communityGen, setCommunityGen] = useState(0)
  const [eventGen, setEventGen] = useState(0)
  const [preview, setPreview] = useState<MediaItem | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const [events, setEvents] = useState<{ id: string; title: string }[]>([])
  const [eventsError, setEventsError] = useState(false)

  // Every event, not only the first page of the events list.
  useEffect(() => {
    if (!communityId) return
    let active = true
    setEventsError(false)
    fetchAllRows<{ id: string; title: string }>((from, to) => supabase
      .from("events")
      .select("id, title")
      .eq("community_id", communityId)
      .is("deleted_at", null)
      .order("start_date", { ascending: false })
      .order("id")
      .range(from, to))
      .then((rows) => { if (active) setEvents(rows) }, () => { if (active) setEventsError(true) })
    return () => { active = false }
  }, [communityId])
  const selectedEvent = events.find((event) => event.id === selectedEventId)

  useEffect(() => () => uploadAbortRef.current?.abort(), [])

  const fetchCommunityMedia = useCallback(async () => {
    if (!communityId) return
    setCommunityMediaLoading(true)
    setCommunityMediaError(null)
    const { data, error } = await supabase
      .from("media")
      .select("*")
      .eq("mediable_type", "community")
      .eq("mediable_id", communityId)
      .order("sort_order", { ascending: true })
    if (error) {
      setCommunityMediaError(error.message)
    } else if (data) {
      setCommunityMedia(data as MediaItem[])
      setCommunityLoaded(0)
      setCommunityGen((g) => g + 1)
    }
    setCommunityMediaLoading(false)
  }, [communityId])

  const fetchEventMedia = useCallback(async (eventId: string) => {
    if (!eventId) { setEventMedia([]); return }
    setEventMediaLoading(true)
    setEventMediaError(null)
    const { data, error } = await supabase
      .from("media")
      .select("*")
      .eq("mediable_type", "event")
      .eq("mediable_id", eventId)
      .order("sort_order", { ascending: true })
    if (error) {
      setEventMediaError(error.message)
    } else if (data) {
      setEventMedia(data as MediaItem[])
      setEventLoaded(0)
      setEventGen((g) => g + 1)
    }
    setEventMediaLoading(false)
  }, [])

  useEffect(() => { fetchCommunityMedia() }, [fetchCommunityMedia])
  useEffect(() => { fetchEventMedia(selectedEventId) }, [selectedEventId, fetchEventMedia])

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !communityId) return
    const controller = new AbortController()
    uploadAbortRef.current = controller
    setUploading(true)
    setUploadProgress(0)
    setUploadError(null)
    try {
      const mediableId = uploadTarget === "community" ? communityId : selectedEventId
      if (!mediableId) throw new Error("Select an event before uploading.")
      const folder = uploadTarget === "community"
        ? CLOUDINARY_FOLDERS.GALLERY_COMMUNITIES
        : CLOUDINARY_FOLDERS.GALLERY_EVENTS
      const uploadOptions = {
        onProgress: setUploadProgress,
        signal: controller.signal,
        folder,
        communityId,
        ...(uploadTarget === "event" && selectedEventId ? { eventId: selectedEventId } : {}),
      }
      const url = uploadType === "video"
        ? await uploadVideoToCloudinary(file, uploadOptions)
        : await uploadToCloudinary(file, uploadOptions)

      const { data: existing, error: selectError } = await supabase
        .from("media")
        .select("sort_order")
        .eq("mediable_type", uploadTarget)
        .eq("mediable_id", mediableId)
        .order("sort_order", { ascending: false })
        .limit(1)
      if (selectError) throw new Error(selectError.message)

      const nextOrder = existing && existing.length > 0 ? existing[0].sort_order + 1 : 0

      const { error: insertError } = await supabase.from("media").insert({
        mediable_type: uploadTarget,
        mediable_id: mediableId,
        url,
        thumbnail_url: uploadType === "video" ? videoPosterUrl(url) : null,
        type: uploadType,
        sort_order: nextOrder,
      })
      if (insertError) throw new Error(insertError.message)

      if (uploadTarget === "community") {
        await fetchCommunityMedia()
      } else {
        await fetchEventMedia(selectedEventId)
      }
    } catch (err) {
      if (err instanceof Error && err.message !== UPLOAD_CANCELLED) {
        setUploadError(err.message)
      }
      console.error("Upload failed:", err)
    } finally {
      uploadAbortRef.current = null
      setUploadProgress(null)
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  const handleDelete = async (item: MediaItem) => {
    const confirmed = window.confirm("Delete this media?")
    if (!confirmed) return
    setUploadError(null)
    const { data, error } = await supabase.from("media").delete().eq("id", item.id).select("id")
    if (error || !data?.length) {
      setUploadError("This media could not be deleted. Please try again.")
      return
    }
    if (item.mediable_type === "community") {
      await fetchCommunityMedia()
    } else {
      await fetchEventMedia(selectedEventId)
    }
  }

  const triggerUpload = (target: "community" | "event", type: "image" | "video") => {
    if (target === "event" && !selectedEventId) return
    setUploadError(null)
    setUploadTarget(target)
    setUploadType(type)
    if (fileInputRef.current) {
      fileInputRef.current.accept = type === "video" ? "video/*" : "image/*"
    }
    fileInputRef.current?.click()
  }

  return (
    <div>
      <h3 className="font-display text-[22px] font-bold tracking-[-0.045em] text-cluvo-primary">Media Gallery</h3>
      <p className="mt-2 text-sm text-neutral-500">Manage photos and videos for your community and events.</p>
      {eventsError && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">Your events could not be loaded. Refresh to try again.</div>
      )}
      {uploadError && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">{uploadError}</div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept={uploadType === "image" ? "image/*" : "video/*"}
        onChange={handleUpload}
        className="hidden"
      />

      <p className="mt-4 text-xs text-neutral-500">Best photo size: 1800 × 1200 (3:2). Other sizes also work.</p>

      {/* Community Media */}
      <section className="mt-8" aria-labelledby="community-media-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 id="community-media-heading" className="font-display text-base font-bold tracking-[-0.03em] text-neutral-800">Community Photos & Videos</h4>
            {!communityMediaLoading && communityMedia.length > 0 && (
              <p className="mt-0.5 text-xs text-neutral-500">{mediaCounts(communityMedia)}</p>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => triggerUpload("community", "image")}
              disabled={uploading}
              aria-label="Add community photo"
              className="chigzo-btn chigzo-btn-primary flex items-center gap-1.5 disabled:opacity-50"
            >
              + Photo
            </button>
            <button
              type="button"
              onClick={() => triggerUpload("community", "video")}
              disabled={uploading}
              aria-label="Add community video"
              className="chigzo-btn chigzo-btn-outline flex items-center gap-1.5 disabled:opacity-50"
            >
              + Video
            </button>
          </div>
        </div>

        {communityMediaLoading ? (
          <MediaSkeletonRow />
        ) : communityMediaError ? (
          <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">{communityMediaError}</div>
        ) : (
          <>
            {uploadTarget === "community" && <UploadProgress percent={uploadProgress} type={uploadType} onCancel={() => uploadAbortRef.current?.abort()} />}
            <MediaLoadProgress loaded={communityLoaded} total={communityMedia.length} />
            {communityMedia.length > 0 ? (
              <MediaShelf
                label="Community media"
                items={communityMedia}
                gen={communityGen}
                onDelete={handleDelete}
                onPreview={setPreview}
                onLoaded={() => setCommunityLoaded((n) => n + 1)}
              />
            ) : !uploading ? (
              <div className="mt-4 flex flex-col items-center justify-center rounded-xl border border-dashed border-neutral-200 bg-white px-6 py-12 text-center">
                <span className="chigzo-icon-tile">
                  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                </span>
                <p className="mt-4 text-[13px] text-neutral-500">No media yet. Add photos and videos for your community.</p>
              </div>
            ) : null}
          </>
        )}
      </section>

      {/* Event Media */}
      <section className="mt-12" aria-labelledby="event-media-heading">
        <h4 id="event-media-heading" className="font-display text-base font-bold tracking-[-0.03em] text-neutral-800">Event Media</h4>
        <p className="mt-1 text-sm text-neutral-500">Select an event to manage its photos and videos.</p>

        <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
          <div className="w-full max-w-xs">
            <label htmlFor="media-event-select" className="chigzo-label">Event</label>
            <DropdownSelect
              id="media-event-select"
              value={selectedEventId}
              onChange={(value) => {
                setSelectedEventId(value)
                setEventMedia([])
                setEventLoaded(0)
              }}
              options={events.map((ev) => ({ value: ev.id, label: ev.title }))}
              placeholder="Select an event..."
              emptyText="No events"
            />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => triggerUpload("event", "image")}
              disabled={uploading || !selectedEventId}
              aria-label="Add event photo"
              className="chigzo-btn chigzo-btn-primary flex items-center gap-1.5 disabled:opacity-50"
            >
              + Photo
            </button>
            <button
              type="button"
              onClick={() => triggerUpload("event", "video")}
              disabled={uploading || !selectedEventId}
              aria-label="Add event video"
              className="chigzo-btn chigzo-btn-outline flex items-center gap-1.5 disabled:opacity-50"
            >
              + Video
            </button>
          </div>
        </div>

        {!selectedEventId ? (
          <p className="mt-4 rounded-xl border border-dashed border-neutral-200 bg-white px-4 py-8 text-center text-sm text-neutral-500">
            Select an event to see its photos and videos.
          </p>
        ) : (
          <div className="mt-4">
            {!eventMediaLoading && eventMedia.length > 0 && (
              <p className="mb-3 text-xs text-neutral-500">{mediaCounts(eventMedia)}</p>
            )}
            {uploadTarget === "event" && <UploadProgress percent={uploadProgress} type={uploadType} onCancel={() => uploadAbortRef.current?.abort()} />}
            <MediaLoadProgress loaded={eventLoaded} total={eventMedia.length} />
            {eventMediaLoading ? (
              <MediaSkeletonRow />
            ) : eventMediaError ? (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600">{eventMediaError}</div>
            ) : eventMedia.length > 0 ? (
              <MediaShelf
                label={`${selectedEvent?.title ?? "Event"} media`}
                items={eventMedia}
                gen={eventGen}
                onDelete={handleDelete}
                onPreview={setPreview}
                onLoaded={() => setEventLoaded((n) => n + 1)}
              />
            ) : !uploading ? (
              <p className="py-8 text-center text-sm text-neutral-500">No media for this event yet.</p>
            ) : null}
          </div>
        )}
      </section>

      <VideoPreviewModal item={preview} onClose={() => setPreview(null)} />
    </div>
  )
}

function mediaCounts(items: MediaItem[]): string {
  const photos = items.filter((item) => item.type === "image").length
  const videos = items.filter((item) => item.type === "video").length
  const parts: string[] = []
  if (photos) parts.push(`${photos} photo${photos === 1 ? "" : "s"}`)
  if (videos) parts.push(`${videos} video${videos === 1 ? "" : "s"}`)
  return parts.join(" · ")
}

function MediaSkeletonRow() {
  return (
    <div className="mt-4 flex gap-3 overflow-hidden">
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="w-[150px] shrink-0 sm:w-[190px] lg:w-[220px]">
          <div className="aspect-[4/3] animate-pulse rounded-xl bg-neutral-100" />
          <div className="mt-2 h-4 w-16 animate-pulse rounded bg-neutral-100" />
        </div>
      ))}
    </div>
  )
}

function MediaShelf({
  label,
  items,
  gen,
  onDelete,
  onPreview,
  onLoaded,
}: {
  label: string
  items: MediaItem[]
  gen: number
  onDelete: (item: MediaItem) => void
  onPreview: (item: MediaItem) => void
  onLoaded: () => void
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)

  const updateOverflow = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    setCanScrollLeft(el.scrollLeft > 4)
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }, [])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    updateOverflow()
    const observer = new ResizeObserver(updateOverflow)
    observer.observe(el)
    el.addEventListener("scroll", updateOverflow, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener("scroll", updateOverflow)
    }
  }, [updateOverflow, items.length])

  const scrollByPage = (direction: 1 | -1) => {
    const el = scrollerRef.current
    if (!el) return
    el.scrollBy({ left: direction * Math.max(el.clientWidth * 0.8, 180), behavior: "smooth" })
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowRight") {
      event.preventDefault()
      scrollByPage(1)
    } else if (event.key === "ArrowLeft") {
      event.preventDefault()
      scrollByPage(-1)
    } else if (event.key === "Home") {
      event.preventDefault()
      scrollerRef.current?.scrollTo({ left: 0, behavior: "smooth" })
    } else if (event.key === "End") {
      event.preventDefault()
      const el = scrollerRef.current
      if (el) el.scrollTo({ left: el.scrollWidth, behavior: "smooth" })
    }
  }

  return (
    <div className="relative mt-4">
      <div
        ref={scrollerRef}
        role="region"
        aria-label={label}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="chigzo-scroll-x flex snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain pb-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cluvo-primary focus-visible:ring-offset-2"
      >
        {items.map((item) => (
          <div
            key={`${item.id}:${gen}`}
            className="w-[150px] shrink-0 snap-start sm:w-[190px] lg:w-[220px]"
          >
            <MediaCard
              item={item}
              onDelete={onDelete}
              onPreview={onPreview}
              onLoaded={onLoaded}
            />
          </div>
        ))}
      </div>

      {canScrollLeft && (
        <button
          type="button"
          onClick={() => scrollByPage(-1)}
          aria-label={`Scroll ${label} left`}
          className="absolute left-1 top-1/2 z-10 hidden h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-neutral-200 bg-white text-neutral-600 shadow-md transition hover:bg-neutral-50 sm:flex"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
        </button>
      )}

      {canScrollRight && (
        <>
          <div className="pointer-events-none absolute inset-y-0 right-0 z-[1] w-10 bg-gradient-to-l from-neutral-50 to-transparent" />
          <button
            type="button"
            onClick={() => scrollByPage(1)}
            aria-label={`Scroll ${label} right`}
            className="absolute right-1 top-1/2 z-10 hidden h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-neutral-200 bg-white text-neutral-600 shadow-md transition hover:bg-neutral-50 sm:flex"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </>
      )}
    </div>
  )
}


function MediaCard({ item, onDelete, onPreview, onLoaded }: { item: MediaItem; onDelete: (item: MediaItem) => void; onPreview?: (item: MediaItem) => void; onLoaded?: () => void }) {
  const isVideo = item.type === "video"
  const [imgError, setImgError] = useState(false)
  const reported = useRef(false)

  const report = useCallback(() => {
    if (reported.current) return
    reported.current = true
    onLoaded?.()
  }, [onLoaded])

  useEffect(() => {
    if (isVideo && !item.thumbnail_url) report()
  }, [isVideo, item.thumbnail_url, report])

  const media = (
    <div className="aspect-[4/3] overflow-hidden">
      {isVideo ? (
        <div className="relative flex h-full items-center justify-center bg-neutral-900">
          {item.thumbnail_url && !imgError ? (
            <img
              src={cloudinaryImageUrl(item.thumbnail_url, { width: 600, height: 450, crop: "fill" })}
              alt=""
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover"
              onLoad={() => report()}
              onError={() => { setImgError(true); report() }}
            />
          ) : (
            <svg className="h-10 w-10 text-white/60" fill="currentColor" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
          <div className="absolute inset-0 flex items-center justify-center">
            <svg className="h-10 w-10 text-white/80" fill="currentColor" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
          </div>
        </div>
      ) : (
        <img
          src={cloudinaryImageUrl(item.url, { width: 600, height: 450, crop: "fill" })}
          alt={item.caption || ""}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onLoad={() => report()}
          onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; report() }}
        />
      )}
    </div>
  )

  return (
    <div className="group relative chigzo-card overflow-hidden">
      {isVideo ? (
        <button
          type="button"
          onClick={() => onPreview?.(item)}
          aria-label={`Play ${item.caption || "video"}`}
          className="block w-full cursor-pointer text-left"
        >
          {media}
        </button>
      ) : (
        <div>{media}</div>
      )}
      <div className="absolute right-1.5 top-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onDelete(item) }}
          className="flex h-7 w-7 items-center justify-center rounded-full bg-red-500 text-white shadow hover:bg-red-600"
          title="Delete"
          aria-label={`Delete ${isVideo ? "video" : "photo"}`}
        >
          <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <div className="px-2.5 py-2">
        <span className="inline-flex items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-500">
          {isVideo ? "Video" : "Photo"}
        </span>
      </div>
    </div>
  )
}

function UploadProgress({ percent, type, onCancel }: { percent: number | null; type: "image" | "video"; onCancel: () => void }) {
  if (percent === null) return null
  const done = percent >= 100
  return (
    <div className="mt-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-100">
        {done ? (
          <div className="h-full w-full animate-pulse rounded-full bg-cluvo-primary" />
        ) : (
          <div className="h-full rounded-full bg-cluvo-primary transition-all" style={{ width: `${percent}%` }} />
        )}
      </div>
      <div className="mt-1 flex items-center justify-between gap-3">
        <p className="text-sm text-neutral-500">
          {done ? "Processing…" : `Uploading ${type === "video" ? "video" : "photo"}… ${percent}%`}
        </p>
        <button type="button" onClick={onCancel} className="text-xs font-medium text-neutral-500 hover:text-neutral-700">
          Cancel
        </button>
      </div>
    </div>
  )
}

function MediaLoadProgress({ loaded, total }: { loaded: number; total: number }) {
  if (total === 0 || loaded >= total) return null
  const percent = Math.round((loaded / total) * 100)
  return (
    <div className="mt-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-100">
        <div className="h-full rounded-full bg-cluvo-primary transition-all" style={{ width: `${percent}%` }} />
      </div>
      <p className="mt-1 text-xs text-neutral-500">Loading media… {loaded}/{total}</p>
    </div>
  )
}

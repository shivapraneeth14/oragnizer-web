import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import Dialog from "./dialog"
import { validateImageFile } from "../lib/cloudinary"

export type PhotoKind = "event" | "banner" | "avatar"

interface Size { width: number; height: number }
interface Position { scale: number; x: number; y: number }

interface PhotoShape extends Size {
  title: string
  tip: string
  /** The middle part that every screen shows. */
  safe: Size
  round: boolean
  /** Shapes the app and chigzo.com cut the photo to (width / height). */
  previews: { label: string; ratio: number; round?: boolean }[]
}

const WIDE = { width: 1800, height: 1200, safe: { width: 780, height: 480 }, round: false }
const WIDE_TIP = "Keep the logo, faces and text inside the box. Some screens cut the edges."

export const PHOTO_SHAPES: Record<PhotoKind, PhotoShape> = {
  event: {
    ...WIDE,
    title: "Adjust event photo",
    tip: WIDE_TIP,
    previews: [
      { label: "App card", ratio: 0.84 },
      { label: "Website card", ratio: 0.66 },
      { label: "Website on a phone", ratio: 1.63 },
      { label: "Website on a laptop", ratio: 2.9 },
    ],
  },
  banner: {
    ...WIDE,
    title: "Adjust banner",
    tip: WIDE_TIP,
    previews: [
      { label: "App card", ratio: 0.79 },
      { label: "App page", ratio: 1.35 },
      { label: "Website on a phone", ratio: 1.63 },
      { label: "Website on a laptop", ratio: 2.9 },
    ],
  },
  avatar: {
    width: 800,
    height: 800,
    safe: { width: 800, height: 800 },
    round: true,
    title: "Adjust avatar",
    tip: "Keep the logo or face inside the circle. Some screens cut the corners.",
    previews: [
      { label: "Circle", ratio: 1, round: true },
      { label: "Square", ratio: 1 },
    ],
  },
}

export const WIDE_PHOTO_HINT = "Best size: 1800 × 1200 (3:2). Keep the logo and text in the middle."
export const AVATAR_HINT = "Best size: 800 × 800 (square)."

const BLURRY_ABOVE = 2
const SCREEN_EDGE = 1600 // the photo is moved around at this size; the saved one uses the original
const clamp = (n: number, limit: number) => Math.min(limit, Math.max(-limit, n))

/** Smallest: the whole photo is inside the safe part. Start: the photo fills the frame. */
export function scaleRange(photo: Size, shape: PhotoShape) {
  const start = Math.max(shape.width / photo.width, shape.height / photo.height)
  const min = shape.round
    ? shape.width / Math.hypot(photo.width, photo.height)
    : Math.min(shape.safe.width / photo.width, shape.safe.height / photo.height)
  return { min, start, max: start * 3 }
}

/** A large photo always covers the frame; a small one always stays inside it. */
export function keepInFrame(photo: Size, shape: PhotoShape, at: Position): Position {
  return {
    scale: at.scale,
    x: clamp(at.x, Math.abs(photo.width * at.scale - shape.width) / 2),
    y: clamp(at.y, Math.abs(photo.height * at.scale - shape.height) / 2),
  }
}

function makeCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("no canvas")
  ctx.imageSmoothingQuality = "high"
  return { canvas, ctx }
}

interface Loaded extends Size {
  original: HTMLImageElement
  screen: HTMLCanvasElement
  /** Soft copy for the empty space, or a plain colour behind a logo without background. */
  behind: HTMLCanvasElement | string
}

function prepare(original: HTMLImageElement): Loaded {
  const { naturalWidth: width, naturalHeight: height } = original
  if (!width || !height) throw new Error("empty photo")
  const shrink = Math.min(1, SCREEN_EDGE / Math.max(width, height))
  const screen = makeCanvas(width * shrink, height * shrink)
  screen.ctx.drawImage(original, 0, 0, screen.canvas.width, screen.canvas.height)
  // A few pixels stretched wide look blurred in every browser.
  const tiny = makeCanvas(12, 12)
  tiny.ctx.drawImage(screen.canvas, 0, 0, 12, 12)
  const px = tiny.ctx.getImageData(0, 0, 12, 12).data
  let seen = 0, light = 0, clear = false
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 250) clear = true
    seen += px[i + 3]
    light += px[i + 3] * (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11)
  }
  const behind = !clear ? tiny.canvas : seen > 0 && light / seen > 200 ? "#183D35" : "#ffffff"
  return { original, screen: screen.canvas, behind, width, height }
}

function paint(canvas: HTMLCanvasElement, photo: Loaded, shape: PhotoShape, at: Position, source: CanvasImageSource) {
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("no canvas")
  const k = canvas.width / shape.width
  const w = photo.width * at.scale * k
  const h = photo.height * at.scale * k
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = "high"
  if (typeof photo.behind === "string") {
    ctx.fillStyle = photo.behind
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  } else {
    ctx.drawImage(photo.behind, 0, 0, canvas.width, canvas.height)
  }
  ctx.drawImage(source, (canvas.width - w) / 2 + at.x * k, (canvas.height - h) / 2 + at.y * k, w, h)
}

interface Props {
  file: File
  kind: PhotoKind
  onUse: (photo: File) => void
  onCancel: () => void
  /** The chosen file cannot be used. */
  onError: (message: string) => void
}

/** Lets the organizer place a chosen photo before it is uploaded. */
export default function PhotoAdjust({ file, kind, onUse, onCancel, onError }: Props) {
  const shape = PHOTO_SHAPES[kind]
  const titleId = useId()
  const [photo, setPhoto] = useState<Loaded | null>(null)
  const [at, setAt] = useState<Position>({ scale: 1, x: 0, y: 0 })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const frameRef = useRef<HTMLCanvasElement>(null)
  const previewRefs = useRef<(HTMLCanvasElement | null)[]>([])
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)
  const errorRef = useRef(onError)
  useEffect(() => { errorRef.current = onError })

  useEffect(() => {
    let active = true
    let url = ""
    const load = async () => {
      try {
        await validateImageFile(file)
      } catch (err) {
        if (active) errorRef.current(err instanceof Error ? err.message : "This photo can't be used.")
        return
      }
      if (!active) return
      url = URL.createObjectURL(file)
      const img = new Image()
      const failed = () => { if (active) errorRef.current("This photo could not be opened. Please choose another one.") }
      img.onerror = failed
      img.onload = () => {
        if (!active) return
        try {
          const loaded = prepare(img)
          setAt({ scale: scaleRange(loaded, PHOTO_SHAPES[kind]).start, x: 0, y: 0 })
          setPhoto(loaded)
        } catch {
          failed()
        }
      }
      img.src = url
    }
    void load()
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [file, kind])

  useEffect(() => {
    const frame = frameRef.current
    if (!photo || !frame) return
    paint(frame, photo, shape, at, photo.screen)
    shape.previews.forEach(({ ratio }, i) => {
      const canvas = previewRefs.current[i]
      if (!canvas) return
      const w = Math.min(frame.width, frame.height * ratio)
      const h = w / ratio
      canvas.getContext("2d")?.drawImage(frame, (frame.width - w) / 2, (frame.height - h) / 2, w, h, 0, 0, canvas.width, canvas.height)
    })
  }, [photo, shape, at])

  if (!photo) return null

  const range = scaleRange(photo, shape)
  const span = Math.log(range.max / range.min)
  const zoom = Math.round((Math.log(at.scale / range.min) / span) * 100)
  const place = (next: (now: Position) => Position) => setAt((now) => keepInFrame(photo, shape, next(now)))
  const setZoom = (value: number) => {
    const scale = range.min * Math.exp((span * value) / 100)
    place((now) => ({ scale, x: (now.x * scale) / now.scale, y: (now.y * scale) / now.scale }))
  }

  const startDrag = (e: PointerEvent<HTMLCanvasElement>) => {
    if (drag.current) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY }
  }
  const moveDrag = (e: PointerEvent<HTMLCanvasElement>) => {
    const from = drag.current
    if (!from || from.id !== e.pointerId) return
    const k = shape.width / (e.currentTarget.getBoundingClientRect().width || shape.width)
    const dx = (e.clientX - from.x) * k
    const dy = (e.clientY - from.y) * k
    drag.current = { id: from.id, x: e.clientX, y: e.clientY }
    place((now) => ({ ...now, x: now.x + dx, y: now.y + dy }))
  }
  const endDrag = (e: PointerEvent<HTMLCanvasElement>) => {
    if (drag.current?.id === e.pointerId) drag.current = null
  }
  const moveByKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const step = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }[e.key]
    if (!step) return
    e.preventDefault()
    place((now) => ({ ...now, x: now.x + step[0], y: now.y + step[1] }))
  }

  const use = () => {
    setSaving(true)
    setSaveError(false)
    const failed = () => { setSaving(false); setSaveError(true) }
    try {
      const { canvas } = makeCanvas(shape.width, shape.height)
      paint(canvas, photo, shape, at, photo.original)
      canvas.toBlob((blob) => {
        if (!blob) { failed(); return }
        onUse(new File([blob], `${kind}.jpg`, { type: "image/jpeg" }))
      }, "image/jpeg", 0.9)
    } catch {
      failed()
    }
  }

  return (
    <Dialog onClose={onCancel} labelledBy={titleId} backdrop="dim" dismissible={false}>
      <div className="max-h-[94dvh] w-full max-w-xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-4 shadow-[var(--shadow-strong)] sm:p-6">
        <h3 id={titleId} className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">{shape.title}</h3>
        <p className="mt-1 text-sm text-neutral-500">Drag the photo to move it. {shape.tip}</p>

        <div className={`relative mx-auto mt-3 overflow-hidden rounded-xl ${shape.round ? "max-w-[260px]" : ""}`}>
          <canvas
            ref={frameRef}
            width={shape.width / 2}
            height={shape.height / 2}
            role="img"
            tabIndex={0}
            aria-label="Your photo. Use the arrow keys to move it."
            onPointerDown={startDrag}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={moveByKey}
            className="block w-full cursor-grab touch-none select-none active:cursor-grabbing"
          />
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 border-2 border-dashed border-white shadow-[0_0_0_2000px_rgba(0,0,0,0.35)] ${shape.round ? "rounded-full" : "rounded-lg"}`}
            style={{ width: `${(shape.safe.width / shape.width) * 100}%`, height: `${(shape.safe.height / shape.height) * 100}%` }}
          />
        </div>

        <label className="mt-3 flex items-center gap-3 text-sm text-neutral-600">
          Size
          <input
            type="range"
            min={0}
            max={100}
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            aria-label="Photo size"
            className="h-6 min-w-0 flex-1 accent-cluvo-primary"
          />
        </label>
        {at.scale > BLURRY_ABOVE && (
          <p role="status" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            This photo is small and may look blurry. Make it smaller here or choose a larger photo.
          </p>
        )}

        <p className="mt-4 text-xs font-medium text-neutral-600">What customers see</p>
        <div className="mt-2 flex flex-wrap items-end gap-3">
          {shape.previews.map(({ label, ratio, round }, i) => (
            <figure key={label} className="m-0">
              <canvas
                ref={(el) => { previewRefs.current[i] = el }}
                width={Math.round(160 * ratio)}
                height={160}
                aria-hidden="true"
                className={`block h-20 ${round ? "rounded-full" : "rounded-lg"}`}
                style={{ width: 80 * ratio }}
              />
              <figcaption className="mt-1 text-[11px] text-neutral-500" style={{ maxWidth: Math.max(72, 80 * ratio) }}>{label}</figcaption>
            </figure>
          ))}
        </div>

        {saveError && <p role="alert" className="mt-3 text-xs text-red-600">The photo could not be prepared. Please try again.</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={saving} className="chigzo-btn chigzo-btn-outline disabled:opacity-50">Cancel</button>
          <button type="button" onClick={use} disabled={saving} className="chigzo-btn chigzo-btn-primary disabled:opacity-50">{saving ? "Preparing…" : "Use photo"}</button>
        </div>
      </div>
    </Dialog>
  )
}

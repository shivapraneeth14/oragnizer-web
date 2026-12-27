import { useCallback, useEffect, useId, useRef, useState } from "react"
import { Html5Qrcode } from "html5-qrcode"
import Dialog from "../dialog"
import { cameraHelp, cameraProblem, type CameraProblem } from "./camera-error"
import { ScanMessage, type ScanResult } from "./scan-result"

interface Props {
  open: boolean
  onClose: () => void
  /** Resolves when the server has answered. */
  onScan: (qrCode: string) => Promise<void> | void
  result?: ScanResult | null
  onDismissResult?: () => void
}

type CameraSpec = string | { facingMode: string }

/** A ticket held in front of the camera counts once until it has been away this long. */
const SAME_TICKET_MS = 3000

/** Stop and release a scanner without letting a failed stop block cleanup. */
async function disposeScanner(scanner: Html5Qrcode | null) {
  if (!scanner) return
  try {
    await scanner.stop()
  } catch {}
  try {
    scanner.clear()
  } catch {}
}

/** Every camera except the one the browser picked first, back cameras before front ones. */
async function otherCameras(): Promise<CameraSpec[]> {
  try {
    const cameras = await Html5Qrcode.getCameras()
    const isFront = (label: string) => (/front|user|facetime/i.test(label) ? 1 : 0)
    return [...cameras].sort((a, b) => isFront(a.label) - isFront(b.label)).map((c) => c.id)
  } catch {
    return []
  }
}

export default function ScanModal({ open, onClose, onScan, result = null, onDismissResult = () => {} }: Props) {
  const [mode, setMode] = useState<"camera" | "type">("camera")
  const [running, setRunning] = useState(false)
  const [problem, setProblem] = useState<CameraProblem | null>(null)
  const [checking, setChecking] = useState(false)
  const [manualCode, setManualCode] = useState("")

  const scannerRef = useRef<Html5Qrcode | null>(null)
  // Every start gets a token. Closing/unmounting bumps it, so an in-flight
  // start knows it has been cancelled and releases its own camera stream.
  const generationRef = useRef(0)
  // Camera work runs one after another: a new start waits until the previous
  // camera is released, or the browser reports the camera as in use.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  const mountedRef = useRef(true)
  const checkingRef = useRef(false)
  const lastScanRef = useRef({ code: "", seen: 0 })

  const onScanRef = useRef(onScan)
  useEffect(() => {
    onScanRef.current = onScan
  }, [onScan])

  // Unique element id so two mounted instances can never share a container.
  const reactId = useId()
  const scannerId = `qr-scanner-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const submit = useCallback(async (code: string) => {
    if (checkingRef.current) return
    checkingRef.current = true
    setChecking(true)
    try {
      await onScanRef.current(code)
    } finally {
      checkingRef.current = false
      if (mountedRef.current) setChecking(false)
    }
  }, [])

  const handleDecoded = useCallback((code: string) => {
    if (checkingRef.current) return
    const now = Date.now()
    const last = lastScanRef.current
    const sameTicket = code === last.code && now - last.seen < SAME_TICKET_MS
    lastScanRef.current = { code, seen: now }
    if (!sameTicket) void submit(code)
  }, [submit])

  const stopScanner = useCallback(() => {
    const scanner = scannerRef.current
    scannerRef.current = null
    generationRef.current += 1
    if (mountedRef.current) setRunning(false)
    if (scanner) queueRef.current = Promise.all([queueRef.current, disposeScanner(scanner)])
  }, [])

  const startScanner = useCallback(() => {
    stopScanner()
    const token = generationRef.current
    const cancelled = () => token !== generationRef.current
    setProblem(null)

    const run = async () => {
      if (cancelled()) return
      const tryCamera = async (camera: CameraSpec) => {
        const scanner = new Html5Qrcode(scannerId)
        scannerRef.current = scanner
        try {
          await scanner.start(
            camera,
            {
              fps: 10,
              qrbox: (width, height) => {
                const size = Math.floor(Math.min(250, Math.min(width, height) * 0.8))
                return { width: size, height: size }
              },
              aspectRatio: 1.0,
            },
            (decodedText) => {
              if (!cancelled()) handleDecoded(decodedText)
            },
            () => {},
          )
        } catch (err) {
          if (scannerRef.current === scanner) scannerRef.current = null
          await disposeScanner(scanner)
          throw err
        }
        // The window may have been closed while the camera was starting.
        if (cancelled()) await disposeScanner(scanner)
      }

      let failure: unknown
      try {
        await tryCamera({ facingMode: "environment" })
      } catch (err) {
        failure = err
        // A blocked camera is blocked for every camera, so the others are not tried.
        if (!cancelled() && cameraProblem(err) !== "blocked") {
          for (const camera of await otherCameras()) {
            if (cancelled()) return
            try {
              await tryCamera(camera)
              failure = undefined
              break
            } catch {
              // The first failure is the one worth showing.
            }
          }
        }
      }

      if (cancelled()) return
      if (failure === undefined) {
        setRunning(true)
      } else {
        console.error("Camera error:", failure)
        setProblem(cameraProblem(failure))
      }
    }
    queueRef.current = queueRef.current.then(run)
  }, [scannerId, stopScanner, handleDecoded])

  // Own the whole camera lifecycle: start on open, stop on close, while typing
  // and on unmount. The cleanup is what prevents the camera staying on when the
  // check-in page is left mid-scan.
  useEffect(() => {
    if (!open || mode !== "camera") return
    startScanner()
    return stopScanner
  }, [open, mode, startScanner, stopScanner])

  useEffect(() => {
    if (open) return
    setMode("camera")
    setProblem(null)
    setManualCode("")
  }, [open])

  // Never keep the camera on in the background; start it again on return.
  useEffect(() => {
    if (!open || mode !== "camera") return
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        // Left alone while starting: the browser's own question can hide the page.
        if (running) stopScanner()
      } else if (!running && !scannerRef.current) {
        startScanner()
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => document.removeEventListener("visibilitychange", onVisibilityChange)
  }, [open, mode, running, startScanner, stopScanner])

  // Start by itself as soon as the camera is allowed in the browser settings.
  useEffect(() => {
    if (!open || mode !== "camera" || problem !== "blocked") return
    let status: PermissionStatus | null = null
    let active = true
    const onChange = () => {
      if (status && status.state !== "denied") startScanner()
    }
    navigator.permissions
      ?.query({ name: "camera" as PermissionName })
      .then((found) => {
        if (!active) return
        status = found
        status.addEventListener("change", onChange)
      })
      .catch(() => {})
    return () => {
      active = false
      status?.removeEventListener("change", onChange)
    }
  }, [open, mode, problem, startScanner])

  useEffect(() => {
    if (result?.success) setManualCode("")
    if (result?.retry) lastScanRef.current = { code: "", seen: 0 }
  }, [result])

  if (!open) return null

  const help = problem ? cameraHelp(problem) : null
  const message = checking ? (
    <div role="status" className="flex items-center gap-3 rounded-xl border border-neutral-200 bg-white px-4 py-4 font-semibold text-cluvo-primary shadow-[var(--shadow-strong)]">
      <span className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-neutral-200 border-t-cluvo-primary" aria-hidden="true" />
      Checking ticket…
    </div>
  ) : result ? (
    <ScanMessage result={result} onDismiss={onDismissResult} />
  ) : null

  return (
    <Dialog onClose={onClose} labelledBy="scan-modal-title" backdrop="darker">
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-2xl border border-neutral-200 bg-white shadow-[var(--shadow-strong)]">
        <div className="flex items-center justify-between border-b border-neutral-200 py-2 pl-4 pr-2">
          <h3 id="scan-modal-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">Scan QR Code</h3>
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 w-11 items-center justify-center text-neutral-500 hover:text-neutral-700"
            aria-label="Close scanner"
          >
            <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="space-y-4 p-4">
          <div className="flex gap-1 rounded-lg bg-neutral-100 p-1">
            {(["camera", "type"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                onClick={() => setMode(value)}
                className={`min-h-11 flex-1 rounded-md text-sm font-semibold ${
                  mode === value ? "bg-white text-cluvo-primary shadow-sm" : "text-neutral-500"
                }`}
              >
                {value === "camera" ? "Camera" : "Type code"}
              </button>
            ))}
          </div>

          {mode === "camera" ? (
            <>
              <div className="relative aspect-square w-full overflow-hidden rounded-lg bg-neutral-900">
                <div id={scannerId} className="h-full w-full" />
                {help && (
                  <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 overflow-y-auto bg-neutral-100 p-5 text-center">
                    <p className="font-display text-lg font-bold text-cluvo-primary">{help.title}</p>
                    {help.text && <p className="text-sm text-neutral-600">{help.text}</p>}
                    {help.steps && (
                      <ol className="list-decimal space-y-2 pl-5 text-left text-sm text-neutral-700">
                        {help.steps.map((step) => <li key={step}>{step}</li>)}
                      </ol>
                    )}
                  </div>
                )}
                {message && <div className="absolute inset-x-2 bottom-2">{message}</div>}
              </div>
              {help ? (
                <button type="button" onClick={startScanner} className="chigzo-btn chigzo-btn-primary w-full py-3">
                  Try again
                </button>
              ) : (
                <p className="text-center text-sm text-neutral-500">
                  {running ? "Point camera at attendee's QR code" : "Starting camera…"}
                </p>
              )}
            </>
          ) : (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault()
                const code = manualCode.trim()
                if (code) void submit(code)
              }}
            >
              <label className="block text-sm font-semibold text-neutral-700">
                QR code value
                <input
                  type="text"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="QR code value..."
                  className="chigzo-input mt-2 w-full"
                  autoFocus
                />
              </label>
              <button
                type="submit"
                disabled={!manualCode.trim() || checking}
                className="chigzo-btn chigzo-btn-primary w-full py-3 disabled:cursor-not-allowed"
              >
                Check In
              </button>
              {message}
            </form>
          )}
        </div>
      </div>
    </Dialog>
  )
}

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { Html5Qrcode } from "html5-qrcode"
import Dialog from "../dialog"

interface Props {
  open: boolean
  onClose: () => void
  onScan: (qrCode: string) => void
}

type CameraSpec = string | { facingMode: string } | { deviceId: string }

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

export default function ScanModal({ open, onClose, onScan }: Props) {
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [manualEntry, setManualEntry] = useState(false)
  const [manualCode, setManualCode] = useState("")

  const scannerRef = useRef<Html5Qrcode | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const startingRef = useRef(false)
  // Every start gets a token. Closing/unmounting bumps it, so an in-flight
  // start knows it has been cancelled and releases its own camera stream.
  const generationRef = useRef(0)
  const mountedRef = useRef(true)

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

  const stopScanner = useCallback(() => {
    const scanner = scannerRef.current
    scannerRef.current = null
    generationRef.current += 1
    startingRef.current = false
    if (mountedRef.current) setScanning(false)
    void disposeScanner(scanner)
  }, [])

  const startScanner = useCallback(async () => {
    if (!containerRef.current) return
    if (scannerRef.current || startingRef.current) return

    startingRef.current = true
    const token = ++generationRef.current
    setError(null)
    setScanning(true)

    let scanner: Html5Qrcode | null = null
    try {
      scanner = new Html5Qrcode(scannerId)
      scannerRef.current = scanner

      let cameraSpec: CameraSpec = { facingMode: "environment" }
      try {
        const cameras = await Html5Qrcode.getCameras()
        if (token !== generationRef.current) {
          await disposeScanner(scanner)
          return
        }
        if (cameras.length > 0) {
          cameraSpec = { deviceId: cameras[cameras.length - 1].id }
        }
      } catch {}

      await scanner.start(
        cameraSpec,
        {
          fps: 10,
          qrbox: { width: 250, height: 250 },
          aspectRatio: 1.0,
        },
        (decodedText) => {
          if (token !== generationRef.current) return
          onScanRef.current(decodedText)
          stopScanner()
        },
        () => {}
      )

      // The modal may have been closed while the camera was starting.
      if (token !== generationRef.current) {
        await disposeScanner(scanner)
        return
      }

      if (mountedRef.current) setScanning(true)
    } catch (err) {
      if (scannerRef.current === scanner) scannerRef.current = null
      await disposeScanner(scanner)
      if (token !== generationRef.current) return

      console.error("Camera error:", err)
      const message = String(err)
      if (message.includes("Permission")) {
        setError("Camera permission denied. Use manual entry below.")
      } else if (message.includes("NotAllowedError")) {
        setError("Camera access denied by browser. Use manual entry below.")
      } else {
        setError("Could not start camera. Use manual entry below.")
      }
      if (mountedRef.current) {
        setScanning(false)
        setManualEntry(true)
      }
    } finally {
      // Don't clobber a newer start that may already be in flight.
      if (token === generationRef.current) startingRef.current = false
    }
  }, [scannerId, stopScanner])

  // Own the whole camera lifecycle: start on open, stop on close, on manual
  // entry, and on unmount. The cleanup is what prevents the camera staying on
  // when the check-in page is left mid-scan.
  useEffect(() => {
    if (!open) {
      stopScanner()
      setError(null)
      setManualEntry(false)
      setManualCode("")
      return
    }

    if (manualEntry) {
      stopScanner()
      return
    }

    void startScanner()
    return () => {
      stopScanner()
    }
  }, [open, manualEntry, startScanner, stopScanner])

  // Never keep the camera on while the tab/app is in the background.
  useEffect(() => {
    if (!open) return
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden" && scannerRef.current && !startingRef.current) {
        stopScanner()
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => document.removeEventListener("visibilitychange", onVisibilityChange)
  }, [open, stopScanner])

  function handleManualSubmit() {
    if (manualCode.trim()) {
      onScan(manualCode.trim())
      onClose()
    }
  }

  if (!open) return null

  return (
    <Dialog onClose={onClose} labelledBy="scan-modal-title" backdrop="darker">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-[var(--shadow-strong)]">
        <div className="flex items-center justify-between border-b border-neutral-200 p-4">
          <h3 id="scan-modal-title" className="font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">Scan QR Code</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-neutral-400 hover:text-neutral-600"
            aria-label="Close scanner"
          >
            <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-4">
          {!manualEntry ? (
            <>
              <div
                id={scannerId}
                ref={containerRef}
                className="w-full aspect-square rounded-lg overflow-hidden bg-neutral-900 mb-4"
              />
              {scanning && (
                <p className="text-center text-sm text-neutral-500">
                  Point camera at attendee's QR code
                </p>
              )}
              {error && (
                <div className="text-center">
                  <p className="text-sm text-red-600 mb-3">{error}</p>
                  <button
                    type="button"
                    onClick={() => setManualEntry(true)}
                    className="text-sm font-semibold text-cluvo-secondary underline hover:text-cluvo-primary"
                  >
                    Enter QR code manually
                  </button>
                </div>
              )}
              {!scanning && !error && (
                <button
                  type="button"
                  onClick={() => void startScanner()}
                  className="chigzo-btn chigzo-btn-primary w-full py-3"
                >
                  Start Camera
                </button>
              )}
            </>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-neutral-600">Enter the QR code value manually:</p>
              <input
                type="text"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleManualSubmit()}
                placeholder="QR code value..."
                className="w-full chigzo-input"
                autoFocus
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleManualSubmit}
                  disabled={!manualCode.trim()}
                  className="chigzo-btn chigzo-btn-primary flex-1 py-3 disabled:cursor-not-allowed"
                >
                  Check In
                </button>
                <button
                  type="button"
                  onClick={() => { setError(null); setManualEntry(false) }}
                  className="chigzo-btn chigzo-btn-outline py-3"
                >
                  Camera
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  )
}

export type CameraProblem = "blocked" | "busy" | "missing" | "other"

/** html5-qrcode rejects with plain text, so the browser's error name is read from it. */
export function cameraProblem(err: unknown): CameraProblem {
  const text = String(err)
  if (/NotAllowed|Permission|SecurityError/i.test(text)) return "blocked"
  if (/NotReadable|TrackStart|AbortError|Could not start video/i.test(text)) return "busy"
  if (/NotFound|DevicesNotFound|Overconstrained|no camera/i.test(text)) return "missing"
  return "other"
}

interface CameraHelp {
  title: string
  text?: string
  steps?: string[]
}

export function cameraHelp(problem: CameraProblem, userAgent = navigator.userAgent): CameraHelp {
  switch (problem) {
    case "blocked":
      return { title: "The camera is blocked", steps: allowSteps(userAgent) }
    case "busy":
      return {
        title: "The camera is in use",
        text: "Close other apps or tabs that use the camera, then try again.",
      }
    case "missing":
      return { title: "No camera found", text: "Use Type code to check in guests on this device." }
    default:
      return { title: "The camera did not start", text: "Try again, or use Type code." }
  }
}

function allowSteps(userAgent: string): string[] {
  if (/iPhone|iPad|iPod/.test(userAgent)) {
    // On iPhone only Safari has settings per website.
    return /CriOS|FxiOS|EdgiOS/.test(userAgent)
      ? ["Open the Settings app of your iPhone", "Tap Apps, then this browser", "Turn on Camera"]
      : [
          "Tap the menu icon next to the website address",
          "Tap Website Settings, then Camera",
          "Choose Allow, then reload this page",
        ]
  }
  return ["Tap the icon next to the website address", "Tap Permissions, then Camera", "Choose Allow"]
}

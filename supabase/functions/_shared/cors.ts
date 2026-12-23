import { optionalEnv } from "./env.ts"

// Used when ALLOWED_ORIGINS is not set. Local origins are allowed only outside production.
export const DEFAULT_ALLOWED_ORIGINS = [
  "https://cluvo.app",
  "https://www.cluvo.app",
  "https://org.cluvo.app",
  "https://admin.cluvo.app",
  "https://chigzo.com",
  "https://www.chigzo.com",
  "*.chigzo.com",
  "https://cluvo-org.vercel.app",
  ...(optionalEnv("APP_ENV") === "production" ? [] : [3000, 5173, 5174, 5175, 8080].flatMap((port) => [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
  ])),
]

export function isOriginAllowed(origin: string, allowedList: string[]): boolean {
  if (allowedList.includes(origin)) return true
  return allowedList.some((pattern) => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2)
      try {
        const parsed = new URL(origin)
        return parsed.protocol === "https:" && (parsed.hostname === suffix || parsed.hostname.endsWith("." + suffix))
      } catch {
        return false
      }
    }
    return false
  })
}

export interface CorsOptions {
  methods?: string
  headers?: string
  maxAge?: string
}

export function getCorsHeaders(req?: Request, options: CorsOptions = {}): Record<string, string> {
  const configured = optionalEnv("ALLOWED_ORIGINS")
  const allowedList = configured
    ? configured.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS

  const origin = req?.headers?.get("origin")
  // Never emit a wildcard ACAO. Echo allowed origins; otherwise fall back to
  // the primary trusted origin (no-Origin server calls do not need CORS).
  const allowOrigin = origin && isOriginAllowed(origin, allowedList)
    ? origin
    : allowedList[0]

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": options.methods ?? "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": options.headers ?? "Content-Type, Authorization, apikey, x-client-info",
    "Access-Control-Max-Age": options.maxAge ?? "86400",
    "Vary": "Origin",
  }
}

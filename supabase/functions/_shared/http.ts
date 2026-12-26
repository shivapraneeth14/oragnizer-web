import { createClient, type SupabaseClient, type User } from "jsr:@supabase/supabase-js@2.112.2"
import { adminMfaRequiredResponse, adminMfaSatisfied } from "./admin-mfa.ts"
import { getCorsHeaders } from "./cors.ts"
import { safeEqual } from "./crypto.ts"
import { requiredEnv } from "./env.ts"
import { logError } from "./logger.ts"
import { recordAlert } from "./alerts.ts"
import { checkRateLimit, rateLimitResponse } from "./rate-limit.ts"

export const service: SupabaseClient = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

const CORS = { methods: "POST, OPTIONS", headers: "Content-Type, Authorization, apikey, x-client-info" }

export function json(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...getCorsHeaders(req, CORS) },
  })
}

type Handler = (ctx: { req: Request; user: User; token: string; body: Record<string, unknown> }) => Promise<Response>

/**
 * A POST endpoint for a signed-in person. With `admin`, the caller must be an
 * administrator with a completed second factor. A check that cannot be
 * completed refuses the request.
 */
export function serveUser(action: string, opts: { admin?: boolean; rateLimitKey?: string }, handler: Handler) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: getCorsHeaders(req, CORS) })
    if (req.method !== "POST") return json(req, 405, { error: "Method not allowed" })
    try {
      const header = req.headers.get("Authorization") ?? ""
      if (!header.startsWith("Bearer ")) return json(req, 401, { error: "Unauthorized." })
      const token = header.slice(7)
      const { data: { user }, error: userError } = await service.auth.getUser(token)
      if (userError || !user) return json(req, 401, { error: "Invalid session." })
      if (opts.admin) {
        const { data: profile, error } = await service.from("profiles").select("is_admin").eq("id", user.id).single()
        if (error) throw error
        if (!profile.is_admin) return json(req, 403, { error: "Access denied." })
        if (!(await adminMfaSatisfied(service, req))) return adminMfaRequiredResponse(req)
      }
      const rl = await checkRateLimit(user.id, opts.rateLimitKey ?? action)
      if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)
      const body = await req.json().catch(() => ({}))
      return await handler({ req, user, token, body: body && typeof body === "object" ? body : {} })
    } catch (err) {
      logError(action, err)
      return json(req, 500, { error: "Something went wrong. Please try again." })
    }
  })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v)

export const blockerText = (blockers: unknown): string =>
  Array.isArray(blockers) ? blockers.map((b) => String(b?.message ?? "")).filter(Boolean).join(" ") : ""

/** True when the caller holds the worker's secret. A wrong one is alerted once, not silently dropped. */
export async function workerAuthorized(worker: string, presented: string | null, secret: string | undefined): Promise<boolean> {
  if (secret && presented && safeEqual(presented, secret)) return true
  await recordAlert(service, {
    severity: "critical",
    category: "auth",
    title: `${worker} received an unauthorized call`,
    details: { hint: secret ? "the caller's secret was missing or wrong" : "the worker has no secret configured" },
  })
  return false
}

/** Success and failure are both recorded, so a worker that stops succeeding is reported. */
export async function recordWorkerRun(worker: string, error?: unknown): Promise<void> {
  const { error: rpcError } = await service.rpc("record_worker_run", {
    p_worker: worker,
    p_ok: error === undefined,
    p_error: error === undefined ? null : error instanceof Error ? error.message : String((error as { message?: string })?.message ?? error),
  })
  if (rpcError) logError(`${worker} health`, rpcError)
}

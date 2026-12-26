import { optionalEnv } from "../_shared/env.ts"
import { json, recordWorkerRun, service as supabase, workerAuthorized } from "../_shared/http.ts"
import { recordAlert } from "../_shared/alerts.ts"
import { logError } from "../_shared/logger.ts"
import { cloudinaryPublicId } from "../_shared/deletion.ts"
import { cloudinarySignature } from "../_shared/cloudinary-sign.ts"

const WORKER = "purge-deleted-accounts"
// final_ruels DEP-8: 50 per run. Each record is its own transaction, so a run
// that is cut short leaves every other record untouched.
const BATCH_LIMIT = 50
const TIME_BUDGET_MS = 50_000

// Cloudinary delete via the destroy API. Uses the account API key and a
// SHA-1 signature over the request params (see _shared/cloudinary-sign.ts).
// Returns true on success, false on failure.
async function cloudinaryDestroy(publicId: string, resourceType: string): Promise<boolean> {
  const apiKey = optionalEnv("CLOUDINARY_API_KEY")
  const apiSecret = optionalEnv("CLOUDINARY_API_SECRET")
  const cloud = optionalEnv("CLOUDINARY_CLOUD_NAME")
  if (!apiKey || !apiSecret || !cloud) return false

  const ts = Math.floor(Date.now() / 1000).toString()
  const signature = await cloudinarySignature(
    { public_id: publicId, timestamp: ts },
    apiSecret,
  )

  const res = await fetch(
    `https://api.cloudinary.com/v1_1/${cloud}/${resourceType}/destroy`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        public_id: publicId,
        timestamp: ts,
        api_key: apiKey,
        signature,
      }),
    },
  )
  // "not found" is also finished: the file is gone.
  const result = await res.json().catch(() => null) as { result?: string } | null
  return res.ok && (result?.result === "ok" || result?.result === "not found")
}

type Outcome = { ok?: boolean; reason?: string; blockers?: Array<{ code: string }> }

async function claim(rpc: string): Promise<string[]> {
  const { data, error } = await supabase.rpc(rpc, { p_limit: BATCH_LIMIT })
  if (error) throw error
  return data ?? []
}

// One record. Whatever goes wrong is contained here: the claim is released and
// the next record continues.
async function finish(kind: "account" | "community", id: string, run: () => PromiseLike<{ data: unknown; error: unknown }>): Promise<boolean> {
  let reason = "error"
  let codes: string[] = []
  try {
    const { data, error } = await run()
    if (error) throw error
    const result = data as Outcome
    if (result.ok) return true
    reason = result.reason ?? "unknown"
    codes = (result.blockers ?? []).map((b) => b.code)
    if (reason === "already_gone" || reason === "already_closed") return false
  } catch (err) {
    logError(`${WORKER} ${kind}`, err)
  }
  const { error: releaseError } = await supabase.rpc("release_deletion_claim", { p_kind: kind, p_id: id })
  if (releaseError) logError(`${WORKER} release`, releaseError) // the claim also expires by itself after 30 minutes
  await recordAlert(supabase, {
    severity: reason === "error" ? "critical" : "warning",
    category: kind === "account" ? "auth" : "community",
    title: kind === "account" ? "Account deletion postponed" : "Community closure postponed",
    dedupeKey: `${kind}:${id}`,
    details: { [`${kind === "account" ? "user" : "community"}_id`]: id, reason, blockers: codes },
  })
  return false
}

async function purgeAccount(id: string) {
  const { data, error } = await supabase.from("profiles").select("avatar_url").eq("id", id).maybeSingle()
  if (error) return { data: null, error }
  return await supabase.rpc("purge_account", { p_user_id: id, p_avatar_public_id: cloudinaryPublicId(data?.avatar_url ?? null) })
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(req, 405, { error: "Method not allowed" })
  if (!(await workerAuthorized(WORKER, req.headers.get("x-purge-secret"), optionalEnv("PURGE_SECRET")))) {
    return json(req, 401, { error: "Unauthorized." })
  }
  try {
    const started = Date.now()
    let accounts = 0, communities = 0, postponed = 0
    // Communities first: closing one can clear the way for its owner's account.
    for (const id of await claim("claim_due_community_deletions")) {
      if (Date.now() - started > TIME_BUDGET_MS) break
      if (await finish("community", id, () => supabase.rpc("close_community", { p_community_id: id }))) communities++
      else postponed++
    }
    for (const id of await claim("claim_due_deletions")) {
      if (Date.now() - started > TIME_BUDGET_MS) break
      if (await finish("account", id, () => purgeAccount(id))) accounts++
      else postponed++
    }
    const mediaRetried = await retryMediaCleanup()
    await recordWorkerRun(WORKER)
    return json(req, 200, { purged: accounts, communities_purged: communities, postponed, media_retried: mediaRetried })
  } catch (err) {
    logError(WORKER, err)
    await recordWorkerRun(WORKER, err)
    return json(req, 500, { error: "Purge run failed." })
  }
})

// Retry pending media-cleanup jobs with exponential backoff.
// A row is deleted only after Cloudinary confirms the destroy.
async function retryMediaCleanup(): Promise<number> {
  const { data: jobs, error } = await supabase
    .from("media_cleanup_jobs")
    .select("id, public_id, resource_type, attempts")
    .eq("status", "pending")
    .lte("next_attempt_at", new Date().toISOString())
    .limit(20)
  if (error) throw error

  let done = 0
  for (const job of jobs ?? []) {
    // Asked again right before deleting: the same file may have been used again.
    const { data: inUse, error: useError } = await supabase.rpc("media_in_use", { p_public_id: job.public_id })
    if (useError) throw useError
    if (inUse) {
      await supabase.from("media_cleanup_jobs").delete().eq("id", job.id)
      continue
    }
    const ok = await cloudinaryDestroy(job.public_id, job.resource_type).catch(() => false)
    if (ok) {
      await supabase.from("media_cleanup_jobs").delete().eq("id", job.id)
      done++
    } else {
      const attempts = job.attempts + 1
      const backoffMin = Math.min(2 ** attempts, 24 * 60) // cap at 24h
      const update: Record<string, unknown> = {
        attempts,
        next_attempt_at: new Date(Date.now() + backoffMin * 60 * 1000).toISOString(),
        last_error_class: "cloudinary_destroy_failed",
      }
      if (attempts >= 10) update.status = "failed"
      await supabase.from("media_cleanup_jobs").update(update).eq("id", job.id)
      if (attempts >= 10) {
        await recordAlert(supabase, {
          severity: "warning",
          category: "ops",
          title: "Cloudinary media cleanup gave up",
          details: { job_id: job.id },
        })
      }
    }
  }
  return done
}

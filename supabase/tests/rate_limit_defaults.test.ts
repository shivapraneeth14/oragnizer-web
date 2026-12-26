// Regression checks for CHIGZO-L-02: every rate-limit action has a default
// and unknown actions fail closed instead of silently allowing.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/rate_limit_defaults.test.ts

import { assert, assertEquals } from "jsr:@std/assert"

const functionsDir = new URL("../functions/", import.meta.url)

async function readDefaultsSource(): Promise<string> {
  return await Deno.readTextFile(new URL("_shared/rate-limit.ts", functionsDir))
}

function parseDefaultKeys(src: string): Set<string> {
  const start = src.indexOf("const DEFAULTS")
  const end = src.indexOf("\n}\n", start)
  assert(start >= 0 && end > start, "DEFAULTS block not found")
  const block = src.slice(start, end)
  const keys = new Set<string>()
  for (const match of block.matchAll(/^\s*"?([a-z0-9-]+)"?:\s*\{/gm)) {
    keys.add(match[1])
  }
  return keys
}

async function parseUsedActions(): Promise<Set<string>> {
  const used = new Set<string>()
  async function scan(dir: URL): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory) {
        await scan(new URL(`${entry.name}/`, dir))
        continue
      }
      if (!entry.name.endsWith(".ts")) continue
      const src = await Deno.readTextFile(new URL(entry.name, dir))
      for (const match of src.matchAll(/checkRateLimit\([^,]+,\s*["']([^"']+)["']/g)) {
        used.add(match[1])
      }
    }
  }
  await scan(functionsDir)
  return used
}

Deno.test("every checkRateLimit action used by edge functions has a default", async () => {
  const defaults = parseDefaultKeys(await readDefaultsSource())
  const used = await parseUsedActions()
  const missing = [...used].filter((action) => !defaults.has(action)).sort()
  assertEquals(missing, [], `missing rate-limit defaults: ${missing.join(", ")}`)
})

Deno.test("checkRateLimit fails closed for unknown actions", async () => {
  const src = await readDefaultsSource()
  assert(src.includes("if (!cfg) {"))
  assert(src.includes("return { allowed: false, remaining: 0, retryAfter: 60 }"))
  assert(!src.includes("return { allowed: true, remaining: 999, retryAfter: 0 }"))
})

Deno.test("all endpoint-facing rate limit actions have positive limits", async () => {
  const src = await readDefaultsSource()
  const bad = [...src.matchAll(/maxRequests:\s*(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => !Number.isFinite(n) || n <= 0)
  assertEquals(bad, [], "rate limits must be positive")
})

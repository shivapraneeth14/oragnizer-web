// The environment hygiene check stops when ripgrep is missing, and GitHub's machines
// do not have it. On 27 December 2026 only the production release forgot to install it,
// which nothing noticed until that release was started.
import { assert, assertEquals } from "jsr:@std/assert"

const dir = new URL("../../.github/workflows/", import.meta.url)

Deno.test("every job that runs the environment hygiene check installs ripgrep first", () => {
  let found = 0
  for (const { name } of Deno.readDirSync(dir)) {
    if (!name.endsWith(".yml")) continue
    // Jobs are the two-space keys under "jobs:".
    const jobs = Deno.readTextFileSync(new URL(name, dir)).split(/^jobs:$/m)[1].split(/^  (?=[\w-]+:$)/m)
    for (const job of jobs) {
      const check = job.indexOf("run: ./scripts/check-env-hygiene.sh")
      if (check < 0) continue
      found++
      const install = job.indexOf("apt-get install -y ripgrep")
      assert(install >= 0 && install < check, `${name}: ${job.split(":")[0]} does not install ripgrep first`)
    }
  }
  assert(found >= 2, "expected the check in CI and in the production release")
})

// Run #49 stopped because the production release ignored deno.lock and got a newer
// library than CI had tested with.
Deno.test("the production release repeats CI's contract tests exactly, with locked versions", () => {
  const read = (name: string) => Deno.readTextFileSync(new URL(name, dir))
  const command = (name: string) => read(name).match(/run: (deno test .* supabase\/tests\b.*)$/m)?.[1]
  assert(command("ci.yml")?.includes("--frozen"))
  assertEquals(command("deploy-prod.yml"), command("ci.yml"))
  for (const { name } of Deno.readDirSync(dir)) {
    if (!name.endsWith(".yml")) continue
    assert(!read(name).includes("--no-lock"), `${name} ignores deno.lock`)
    for (const [, v] of read(name).matchAll(/deno-version: (\S+)/g)) assertEquals(v, "v2.9.10", name)
  }
})

// The environment hygiene check stops when ripgrep is missing, and GitHub's machines
// do not have it. On 27 December 2026 only the production release forgot to install it,
// which nothing noticed until that release was started.
import { assert } from "jsr:@std/assert"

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

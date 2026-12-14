import { createRequire } from "node:module";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Copies the country flag SVGs used by the phone input into the app's public
// folder so they are served from our own origin. The component previously
// defaulted to an external GitHub Pages URL, which production CSP blocks.
// Generated at build time from the pinned `country-flag-icons` package; the
// output folder is gitignored.

const require = createRequire(import.meta.url);
const packageDir = dirname(require.resolve("country-flag-icons/package.json"));
const source = join(packageDir, "3x2");
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(projectRoot, "public", "flags");

const files = readdirSync(source).filter((name) => name.endsWith(".svg"));
if (files.length === 0) {
  throw new Error(`[flags] no SVGs found in ${source}`);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const name of files) {
  copyFileSync(join(source, name), join(target, name));
}
console.log(`[flags] copied ${files.length} SVGs to public/flags`);

/** Cross-compile the standalone binaries.
 *
 *  `bun build --compile` embeds the runtime, so the result needs neither
 *  Bun nor Node on the target machine. That is the Go-binary
 *  distribution story without leaving TypeScript, and it is what lets a
 *  git hook call fieldbook by absolute path with nothing installed. */
import { $ } from "bun";
import { mkdir } from "node:fs/promises";

$.throws(false);

const TARGETS = [
  { name: "darwin-arm64", flag: "bun-darwin-arm64" },
  { name: "darwin-x64", flag: "bun-darwin-x64" },
  { name: "linux-x64", flag: "bun-linux-x64" },
  { name: "linux-arm64", flag: "bun-linux-arm64" },
  // Windows support in Bun is newer than its Unix support, and git hooks
  // on Windows are already fiddly. Built, but verify before promising.
  { name: "windows-x64", flag: "bun-windows-x64", ext: ".exe" },
];

const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const wanted = only.length ? TARGETS.filter((t) => only.includes(t.name)) : TARGETS;

await mkdir("dist", { recursive: true });
let failures = 0;

for (const t of wanted) {
  const out = `dist/fieldbook-${t.name}${t.ext ?? ""}`;
  process.stdout.write(`building ${t.name.padEnd(14)} `);
  const started = Date.now();
  const r = await $`bun build ./src/cli.ts --compile --minify --target=${t.flag} --outfile ${out}`.quiet().nothrow();
  if (r.exitCode !== 0) {
    failures += 1;
    console.log(`failed\n${r.stderr.toString().trim().split("\n").slice(0, 3).join("\n")}`);
    continue;
  }
  const size = Bun.file(out).size;
  console.log(`${(size / 1e6).toFixed(1)} MB  ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

console.log(failures ? `\n${failures} target(s) failed.` : "\nAll targets built.");
process.exit(failures ? 1 : 0);

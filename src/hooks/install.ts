/** Hook installation.
 *
 *  Hooks call the binary by absolute path, never through a package
 *  runner. That cost lands on every single commit, and a commit that
 *  waits on package resolution or a network round-trip is a hook people
 *  remove. An existing hook is wrapped, not replaced. */
import { join } from "node:path";
import { mkdir, chmod, stat, realpath, rename, rm } from "node:fs/promises";
import { git } from "../util/sh.ts";
import { binPath, STORE, validateStore } from "../paths.ts";
import * as blocks from "../util/blocks.ts";
import { atomicWrite } from "../util/fs.ts";

export const HOOKS = ["prepare-commit-msg", "post-commit"] as const;
export type HookName = (typeof HOOKS)[number];

export type HookResult = { hook: HookName; action: "created" | "wrapped" | "updated" | "unchanged"; path: string };

export async function hooksDir(root: string): Promise<string> {
  const configured = await git("-C", root, "config", "--get", "core.hooksPath");
  const gitDir = (await git("-C", root, "rev-parse", "--git-dir")) || ".git";
  const base = gitDir.startsWith("/") ? gitDir : join(root, gitDir);
  return configured ? (configured.startsWith("/") ? configured : join(root, configured)) : join(base, "hooks");
}

/** The command a hook runs. Resolution order is deliberate: the installed
 *  binary first, then anything on PATH. There is no package-runner
 *  fallback: the bare npm name "fieldbook" belongs to an unrelated
 *  package, and running it on every commit would execute foreign code.
 *
 *  The store is baked in so a commit made from a shell without
 *  FIELDBOOK_STORE still lands in the store the hook was installed for.
 *  install() passes it through validateStore, which limits it to
 *  characters that need no shell escaping. */
function script(hook: HookName, bin: string, store: string): string {
  return [
    `if [ -x "${bin}" ]; then`,
    `  "${bin}" hook ${hook} --store "${store}" "$@" || true`,
    `elif command -v fieldbook >/dev/null 2>&1; then`,
    `  fieldbook hook ${hook} --store "${store}" "$@" || true`,
    `fi`,
  ].join("\n");
}

/** Install or refresh the hooks. With `existingOnly`, only hooks that
 *  already carry a fieldbook block are rewritten: sync uses it to move
 *  hooks to a new store without reinstalling hooks someone removed. */
export async function install(root: string, store = STORE, opts: { existingOnly?: boolean } = {}): Promise<HookResult[]> {
  // The store is written inside double quotes in a shell script. Callers
  // validate it already; checking here too means no caller can forget.
  store = await validateStore(root, store);
  const dir = await hooksDir(root);
  await mkdir(dir, { recursive: true });
  const bin = binPath();
  const out: HookResult[] = [];

  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const f = Bun.file(path);
    const had = await f.exists();
    const existing = had ? await f.text() : "";
    const m = blocks.markers(`hook:${hook}`, "hash");
    if (opts.existingOnly && !blocks.has(existing, m)) continue;

    let next: string;
    if (blocks.has(existing, m)) {
      next = blocks.upsert(existing, m, script(hook, bin, store));
    } else if (!had || !existing.trim()) {
      next = blocks.upsert("#!/bin/sh\n", m, script(hook, bin, store));
    } else {
      const base = existing.startsWith("#!") ? existing : `#!/bin/sh\n${existing}`;
      const newline = base.indexOf("\n");
      const shebang = base.slice(0, newline);
      const body = base.slice(newline + 1).replace(/\s+$/, "");
      const managed = blocks.upsert("", m, script(hook, bin, store)).trim();
      // The original runs in a subshell so even `exit` or `exec` cannot
      // make Fieldbook unreachable. Its status is preserved exactly.
      next = `${shebang}\n(\n${body}\n)\nfieldbook_status=$?\n${managed}\nexit "$fieldbook_status"\n`;
    }
    if (had && next === existing) { out.push({ hook, action: "unchanged", path }); continue; }
    await atomicWrite(path, next);
    await chmod(path, 0o755);
    out.push({ hook, action: had ? (blocks.has(existing, m) ? "updated" : "wrapped") : "created", path });
  }
  return out;
}

export async function missing(root: string): Promise<{ hook: HookName; path: string }[]> {
  const dir = await hooksDir(root);
  const out: { hook: HookName; path: string }[] = [];
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const file = Bun.file(path);
    const text = (await file.exists()) ? await file.text() : "";
    if (!blocks.has(text, blocks.markers(`hook:${hook}`, "hash"))) out.push({ hook, path });
  }
  return out;
}

export type HookState = { hook: HookName; path: string; installed: boolean; store: string | null };

/** What each hook would do on the next commit, including the store it
 *  was installed for. A block without `--store` predates the option and
 *  therefore uses the default store. */
export async function state(root: string): Promise<HookState[]> {
  const dir = await hooksDir(root);
  const out: HookState[] = [];
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const file = Bun.file(path);
    const text = (await file.exists()) ? await file.text() : "";
    const block = blocks.read(text, blocks.markers(`hook:${hook}`, "hash"));
    if (block === null) { out.push({ hook, path, installed: false, store: null }); continue; }
    out.push({ hook, path, installed: true, store: /--store "([^"]+)"/.exec(block)?.[1] ?? STORE });
  }
  return out;
}

export async function uninstall(root: string): Promise<string[]> {
  const dir = await hooksDir(root);
  const removed: string[] = [];
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const f = Bun.file(path);
    if (!(await f.exists())) continue;
    const text = await f.text();
    const m = blocks.markers(`hook:${hook}`, "hash");
    if (!blocks.has(text, m)) continue;
    const next = blocks.remove(text, m);
    await atomicWrite(path, next);
    removed.push(path);
  }
  return removed;
}

/** Put a runnable copy of fieldbook where the hooks expect it.
 *
 *  This has to work even when init was invoked through `bunx`, which
 *  leaves no persistent binary behind. */
export async function installBinary(self = process.execPath): Promise<{ path: string; how: string } | null> {
  const target = binPath();
  try {
    await mkdir(join(target, ".."), { recursive: true });
    const isCompiled = !/\/(bun|node)(\.exe)?$/.test(self);

    if (isCompiled) {
      const src = Bun.file(self);
      if (await src.exists()) {
        // Running from the installed binary: copying onto itself truncates it to 0 bytes.
        if (await sameFile(self, target)) return { path: target, how: "already installed" };
        // Temp file + rename, so a failed copy never leaves a truncated binary at target.
        const tmp = `${target}.${process.pid}.tmp`;
        try {
          await Bun.write(tmp, src);
          await chmod(tmp, 0o755);
          await rename(tmp, target);
        } catch (e) {
          await rm(tmp, { force: true });
          throw e;
        }
        return { path: target, how: "copied the running binary" };
      }
    }

    // Running from source: write a launcher that pins this checkout.
    const entry = Bun.fileURLToPath(new URL("../cli.ts", import.meta.url));
    if (await Bun.file(entry).exists()) {
      await atomicWrite(target, `#!/bin/sh\nexec "${self}" run "${entry}" "$@"\n`);
      await chmod(target, 0o755);
      return { path: target, how: "wrote a launcher for this checkout" };
    }
    return null;
  } catch {
    return null;
  }
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try { return (await realpath(a)) === (await realpath(b)); } catch { return false; }
}

export async function binaryPresent(): Promise<boolean> {
  try { return (await stat(binPath())).isFile(); } catch { return false; }
}

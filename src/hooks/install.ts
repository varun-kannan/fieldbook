/** Hook installation.
 *
 *  Hooks call the binary by absolute path, never through a package
 *  runner. That cost lands on every single commit, and a commit that
 *  waits on package resolution or a network round-trip is a hook people
 *  remove. An existing hook is kept: a shell hook is wrapped, and any
 *  other (Python, Node, a binary, a symlink) is moved aside and called. */
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { mkdir, chmod, lstat, stat, realpath, rename, rm } from "node:fs/promises";
import { git } from "../util/sh.ts";
import { binPath, STORE, validateStore } from "../paths.ts";
import * as blocks from "../util/blocks.ts";
import { assertNoLinks, atomicWrite } from "../util/fs.ts";

export const HOOKS = ["prepare-commit-msg", "post-commit"] as const;
export type HookName = (typeof HOOKS)[number];

export type HookResult = { hook: HookName; action: "created" | "wrapped" | "repaired" | "updated" | "unchanged" | "skipped"; path: string; reason?: string };

/** Where the original of a hook that cannot be wrapped is kept. */
export const ORIGINAL = ".fieldbook-orig";

/** The directory git runs hooks from. `--git-path` applies core.hooksPath
 *  and, in a linked worktree, the common git directory, where a worktree's
 *  own `.git/worktrees/<name>/hooks` would never run. */
export async function hooksDir(root: string): Promise<string> {
  const path = (await git("-C", root, "rev-parse", "--git-path", "hooks")) || join(".git", "hooks");
  return isAbsolute(path) ? path : join(root, path);
}

async function lstatOrNull(path: string) {
  try { return await lstat(path); } catch { return null; }
}

const LINKED_PATH_REASON = "effective hooks path contains a symlink";
const OUTSIDE_PATH_REASON = "effective hooks path is outside the repository and git common directory";

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function hooksPathReason(root: string, dir: string): Promise<string | null> {
  const commonRaw = await git("-C", root, "rev-parse", "--git-common-dir");
  const common = isAbsolute(commonRaw) ? commonRaw : join(root, commonRaw || ".git");
  if (within(root, dir)) {
    try {
      await assertNoLinks(root, dir, "dir");
      return null;
    } catch (error) {
      if (error instanceof Error && error.message.includes(" is a symlink.")) return LINKED_PATH_REASON;
      throw error;
    }
  }
  const resolvedRoot = await realpath(root);
  const resolvedCommon = await realpath(common).catch(() => common);
  const resolvedDir = await realpath(dir).catch(() => dir);
  if (!within(resolvedRoot, resolvedDir) && !within(resolvedCommon, resolvedDir) && !within(common, dir)) return OUTSIDE_PATH_REASON;
  if (within(resolvedCommon, resolvedDir)) return null;
  try {
    await assertNoLinks(root, dir, "dir");
    return null;
  } catch (error) {
    if (error instanceof Error && error.message.includes(" is a symlink.")) return LINKED_PATH_REASON;
    throw error;
  }
}

/** A hook's text when it is a regular file; "" for a link or anything else. */
async function hookText(path: string): Promise<string> {
  return (await lstatOrNull(path))?.isFile() ? Bun.file(path).text() : "";
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "ash"]);

/** Whether a hook's body can run inside an sh subshell: no shebang (git
 *  runs it with sh) or a shebang naming a POSIX-family shell. */
export function isShellHook(text: string): boolean {
  if (!text.startsWith("#!")) return true;
  const words = text.slice(2, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n")).trim().split(/\s+/);
  let program = basename(words[0] ?? "");
  if (program === "env") program = basename(words.slice(1).find((w) => !w.startsWith("-")) ?? "");
  return SHELLS.has(program);
}

// The previous release wrapped every existing hook in an sh subshell,
// whatever its shebang. A Python or Node hook wrapped that way fails to
// parse on every commit. This is that exact shape, with or without the
// managed block (an uninstall by that release removed only the block).
const LEGACY = /^(#![^\n]*)\n\(\n([\s\S]*)\n\)\nfieldbook_status=\$\?\n([\s\S]*?)\n*exit "\$fieldbook_status"\n*$/;

/** The original text of a non-shell hook the previous release wrapped,
 *  or null when the hook is not in that shape. The release trimmed
 *  trailing whitespace from the body, so one newline is restored. */
export function legacyOriginal(text: string): string | null {
  if (isShellHook(text)) return null;
  const m = LEGACY.exec(text);
  if (!m) return null;
  const rest = m[3]!.trim();
  if (rest && !/^# BEGIN fieldbook:hook:[a-z-]+\n[\s\S]*\n# END fieldbook:hook:[a-z-]+$/.test(rest)) return null;
  return `${m[1]}\n${m[2]}\n`;
}

/** Why a hook cannot work as it stands: a legacy wrap fieldbook can undo,
 *  or some other non-shell hook carrying an sh block, which only a person
 *  can sort out. */
export function hookProblem(text: string): "legacy" | "non-shell" | null {
  if (legacyOriginal(text) !== null) return "legacy";
  if (!isShellHook(text) && /^# BEGIN fieldbook:hook:/m.test(text)) return "non-shell";
  return null;
}

/** A hook that runs the moved-aside original with the same arguments and
 *  stdin, then fieldbook, and exits with the original's status. Git never
 *  runs a hook that is not executable, so neither does this. */
function callOriginal(hook: HookName, managed: string): string {
  return [
    "#!/bin/sh",
    `fieldbook_original="$(dirname "$0")/${hook}${ORIGINAL}"`,
    "fieldbook_status=0",
    `if [ -x "$fieldbook_original" ]; then "$fieldbook_original" "$@"; fieldbook_status=$?; fi`,
    managed,
    `exit "$fieldbook_status"`,
    "",
  ].join("\n");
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
  const fallbackPath = (process.env.PATH ?? "").split(":").filter((entry) => isAbsolute(entry)).join(":");
  return [
    `if [ -x "${bin}" ]; then`,
    `  "${bin}" hook ${hook} --store "${store}" "$@" || true`,
    `elif PATH="${fallbackPath}" command -v fieldbook >/dev/null 2>&1; then`,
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
  // A hooks directory inside the working tree (core.hooksPath) is
  // repository content, and must not lead out of it through a link.
  const pathReason = await hooksPathReason(root, dir);
  if (pathReason) return HOOKS.map((hook) => ({ hook, action: "skipped", path: join(dir, hook), reason: pathReason }));
  await mkdir(dir, { recursive: true });
  const bin = binPath();
  const out: HookResult[] = [];

  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const info = await lstatOrNull(path);
    const had = info !== null;
    const existing = await hookText(path);
    const m = blocks.markers(`hook:${hook}`, "hash");
    const legacy = legacyOriginal(existing);
    if (opts.existingOnly && !(legacy !== null && existing.includes(m.begin)) && !blocks.has(existing, m)) continue;

    if (legacy !== null && info) {
      // Undo the broken wrap, then install the way a non-shell hook is
      // installed now: the original moves aside, unchanged, and is called.
      const original = `${path}${ORIGINAL}`;
      if (await lstatOrNull(original)) { out.push({ hook, action: "skipped", path, reason: `${hook}${ORIGINAL} already exists next to a hook the previous release wrapped; restore the original by hand` }); continue; }
      await atomicWrite(original, legacy);
      await chmod(original, info.mode & 0o7777);
      await atomicWrite(path, callOriginal(hook, blocks.upsert("", m, script(hook, bin, store)).trim()));
      await chmod(path, 0o755);
      out.push({ hook, action: "repaired", path });
      continue;
    }

    let next: string;
    if (blocks.has(existing, m)) {
      next = blocks.upsert(existing, m, script(hook, bin, store));
    } else if (!had || (info.isFile() && !existing.trim())) {
      next = blocks.upsert("#!/bin/sh\n", m, script(hook, bin, store));
    } else if (!info.isFile() || !isShellHook(existing)) {
      // Wrapping only works for sh syntax, and rewriting a symlink would
      // replace it (or write through it). The original moves aside as it
      // is, link or file, and the new hook calls it.
      const original = `${path}${ORIGINAL}`;
      if ((!info.isFile() && !info.isSymbolicLink()) || (await lstatOrNull(original))) { out.push({ hook, action: "skipped", path }); continue; }
      await rename(path, original);
      await atomicWrite(path, callOriginal(hook, blocks.upsert("", m, script(hook, bin, store)).trim()));
      await chmod(path, 0o755);
      out.push({ hook, action: "wrapped", path });
      continue;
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
    if (!blocks.has(await hookText(path), blocks.markers(`hook:${hook}`, "hash"))) out.push({ hook, path });
  }
  return out;
}

export type HookState = { hook: HookName; path: string; installed: boolean; store: string | null; reason?: string; problem?: "legacy" | "non-shell" };

/** What each hook would do on the next commit, including the store it
 *  was installed for. A block without `--store` predates the option and
 *  therefore uses the default store. */
export async function state(root: string): Promise<HookState[]> {
  const dir = await hooksDir(root);
  const pathReason = await hooksPathReason(root, dir);
  if (pathReason) return HOOKS.map((hook) => ({ hook, path: join(dir, hook), installed: false, store: null, reason: pathReason }));
  const out: HookState[] = [];
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const text = await hookText(path);
    const problem = hookProblem(text);
    const block = blocks.read(text, blocks.markers(`hook:${hook}`, "hash"));
    if (block === null) { out.push({ hook, path, installed: false, store: null, ...(problem ? { problem } : {}) }); continue; }
    out.push({ hook, path, installed: true, store: /--store "([^"]+)"/.exec(block)?.[1] ?? STORE, ...(problem ? { problem } : {}) });
  }
  return out;
}

export async function uninstall(root: string): Promise<string[]> {
  const dir = await hooksDir(root);
  const removed: string[] = [];
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const text = await hookText(path);
    const m = blocks.markers(`hook:${hook}`, "hash");
    const legacy = legacyOriginal(text);
    if (legacy === null && !blocks.has(text, m)) continue;
    const original = `${path}${ORIGINAL}`;
    // A hook that only calls a moved-aside original gets the original back,
    // exactly as it was: same bytes, same mode, still a link if it was one.
    if (text.includes(`${hook}${ORIGINAL}`) && (await lstatOrNull(original))) await rename(original, path);
    else if (legacy !== null) await atomicWrite(path, legacy);
    else await atomicWrite(path, blocks.remove(text, m));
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

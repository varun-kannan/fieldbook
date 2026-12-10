/** Hook installation.
 *
 *  Hooks call the binary by absolute path, never through a package
 *  runner. That cost lands on every single commit, and a commit that
 *  waits on package resolution or a network round-trip is a hook people
 *  remove. An existing hook is kept: a shell hook is wrapped, and any
 *  other (Python, Node, a binary, a symlink) is moved aside and called. */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mkdir, chmod, lstat, stat, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { git } from "../util/sh.ts";
import { binPath, STORE, validateStore } from "../paths.ts";
import * as blocks from "../util/blocks.ts";
import { assertNoLinks, atomicWrite } from "../util/fs.ts";
import { utf8 } from "../util/text.ts";

export const HOOKS = ["prepare-commit-msg", "post-commit"] as const;
export type HookName = (typeof HOOKS)[number];

export type HookResult = { hook: HookName; action: "created" | "wrapped" | "repaired" | "updated" | "unchanged" | "skipped"; path: string; reason?: string; warning?: string };

/** The suffix an earlier release gave a moved-aside original, next to
 *  the hook. Such originals are moved to ORIGINALS on the next install. */
export const ORIGINAL = ".fieldbook-orig";

/** The folder, inside the hooks directory, that holds each original that
 *  could not be wrapped under its own name. A hook that dispatches on the
 *  name it was called by (one script linked as every hook) still sees
 *  `post-commit`, not `post-commit.fieldbook-orig`. */
export const ORIGINALS = "fieldbook-orig";

export function originalPath(dir: string, hook: HookName): string {
  return join(dir, ORIGINALS, hook);
}

/** Hooks bigger than this are never parsed: a hook fieldbook can wrap is
 *  a few lines long, and anything this large is moved aside unread. */
const MAX_HOOK_BYTES = 1_000_000;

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

async function moveOriginal(from: string, to: string): Promise<void> {
  const info = await lstat(from);
  await mkdir(dirname(to), { recursive: true });
  if (!info.isSymbolicLink()) { await rename(from, to); return; }
  const target = await readlink(from);
  const adjusted = isAbsolute(target) ? target : relative(dirname(to), resolve(dirname(from), target));
  await rm(to, { force: true });
  await symlink(adjusted, to);
  await rm(from);
}

const LINKED_PATH_REASON = "effective hooks path contains a symlink";
const FOREIGN_GITDIR_REASON = "repository's .git points at a git directory that belongs to another work tree";
const UNPROVEN_GITDIR_REASON = `${FOREIGN_GITDIR_REASON}; add and stage a file in this work tree, then retry`;

const real = (path: string) => realpath(path).catch(() => resolve(path));

async function indexBelongsTo(root: string, gitDir: string, top: string): Promise<boolean> {
  const output = await git("-C", root, `--git-dir=${gitDir}`, "ls-files", "--debug", "-z");
  const chunks = output.split("\0");
  let path = chunks.shift() ?? "";
  if (!path || chunks.length === 0) return false;
  const metadata = /^  ctime: \d+:\d+\n  mtime: \d+:\d+\n  dev: (\d+)\tino: (\d+)\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: \d+\n?/;
  for (const chunk of chunks) {
    const match = metadata.exec(chunk);
    if (!match) return false;
    const candidate = resolve(root, path);
    if (!within(top, candidate)) return false;
    const info = await stat(candidate).catch(() => null);
    if (!info || info.dev % 2 ** 32 !== Number(match[1]) || info.ino % 2 ** 32 !== Number(match[2]) || info.size !== Number(match[3])) return false;
    path = chunk.slice(match[0].length);
  }
  return path === "";
}

/** Why the git directory git uses here is not this work tree's own, or
 *  null when it is. A `.git` file can name any git directory on the disk,
 *  and an unpacked archive can ship one pointing at a sibling checkout's
 *  `.git`: installing hooks would then rewrite that other repository's
 *  hooks. Accepted: a `.git` directory (or link) git resolves to with no
 *  core.worktree elsewhere; a linked worktree whose gitdir file points
 *  back at this `.git`; and a submodule-style or separate git directory
 *  whose core.worktree or existing index identifies this work tree. A
 *  GIT_DIR in the environment is the caller's own choice and is not
 *  second-guessed. */
export async function gitDirReason(root: string): Promise<string | null> {
  if (process.env.GIT_DIR) return null;
  const raw = await git("-C", root, "rev-parse", "--absolute-git-dir");
  if (!raw) return null;
  const gitDir = await real(raw);
  const top = await real(root);
  const dotGit = join(root, ".git");
  const info = await lstatOrNull(dotGit);
  if (!info) return FOREIGN_GITDIR_REASON;
  let pointed: string;
  if (info.isFile()) {
    const text = info.size <= 4096 ? utf8(await Bun.file(dotGit).arrayBuffer()) : null;
    const target = /^gitdir: *(.+?)\r?\n?$/.exec(text ?? "")?.[1];
    if (!target) return FOREIGN_GITDIR_REASON;
    pointed = await real(resolve(root, target));
  } else {
    pointed = await real(dotGit);
  }
  if (pointed !== gitDir) return FOREIGN_GITDIR_REASON;
  if (info.isFile() && (await lstatOrNull(join(gitDir, "commondir")))) {
    const back = utf8(await Bun.file(join(gitDir, "gitdir")).arrayBuffer().catch(() => new ArrayBuffer(0)))?.trim();
    return back && (await real(resolve(gitDir, back))) === (await real(dotGit)) ? null : FOREIGN_GITDIR_REASON;
  }
  // A `.git` directory holding a commondir file makes git treat this tree
  // as a linked worktree of whatever repository commondir names, with no
  // back-pointer to check, so the hooks path lands in that repository.
  if (!info.isFile()) {
    if (await lstatOrNull(join(gitDir, "commondir"))) return FOREIGN_GITDIR_REASON;
    const common = await git("-C", root, "rev-parse", "--git-common-dir");
    if (common && (await real(resolve(root, common))) !== gitDir) return FOREIGN_GITDIR_REASON;
  }
  const config = join(gitDir, "config");
  const worktree = await git("config", "--file", config, "--get", "core.worktree");
  if (worktree) return (await real(resolve(gitDir, worktree))) === top ? null : FOREIGN_GITDIR_REASON;
  if (info.isFile()) {
    const inferred = await git("-C", root, `--git-dir=${gitDir}`, "rev-parse", "--show-toplevel");
    if (!inferred || (await real(inferred)) !== top) return FOREIGN_GITDIR_REASON;
    if (!(await lstatOrNull(join(gitDir, "index")))) return UNPROVEN_GITDIR_REASON;
    return (await indexBelongsTo(root, gitDir, top)) ? null : FOREIGN_GITDIR_REASON;
  }
  if ((await git("config", "--file", config, "--bool", "--get", "core.bare")) === "true") return FOREIGN_GITDIR_REASON;
  if (basename(gitDir) === ".git" && dirname(gitDir) !== top) return FOREIGN_GITDIR_REASON;
  return null;
}
const OUTSIDE_PATH_REASON = "effective hooks path is outside the repository and git common directory";

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function hooksPathReason(root: string, dir: string): Promise<string | null> {
  const foreign = await gitDirReason(root);
  if (foreign) return foreign;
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

/** A hook's text when it is a regular file; "" for a link or anything
 *  else. `opaque` marks a regular file that is too big or not UTF-8:
 *  text decoded leniently and written back would destroy it. */
async function readHook(path: string): Promise<{ text: string; opaque: boolean }> {
  const info = await lstatOrNull(path);
  if (!info?.isFile()) return { text: "", opaque: false };
  if (info.size > MAX_HOOK_BYTES) return { text: "", opaque: true };
  const text = utf8(await Bun.file(path).arrayBuffer());
  return text === null ? { text: "", opaque: true } : { text, opaque: false };
}

async function hookText(path: string): Promise<string> {
  return (await readHook(path)).text;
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
// parse on every commit. The shape, with or without the managed block (an
// uninstall by that release removed only the block), is
//   <shebang>\n(\n<body>\n)\nfieldbook_status=$?\n<rest>\n*exit "$fieldbook_status"\n*
// with the last status line taken as the end of the body. It is matched
// with indexOf: a regular expression for it backtracks quadratically on a
// hook that repeats the status line, and hooks can be repository files.
const LEGACY_STATUS = "\n)\nfieldbook_status=$?\n";
const LEGACY_EXIT = 'exit "$fieldbook_status"';

/** The original text of a non-shell hook the previous release wrapped,
 *  or null when the hook is not in that shape. The release trimmed
 *  trailing whitespace from the body, so one newline is restored. */
export function legacyOriginal(text: string): string | null {
  if (text.length > MAX_HOOK_BYTES || !text.startsWith("#!") || isShellHook(text)) return null;
  const newline = text.indexOf("\n");
  if (newline === -1 || !text.startsWith("(\n", newline + 1)) return null;
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  if (!text.startsWith(LEGACY_EXIT, end - LEGACY_EXIT.length)) return null;
  end -= LEGACY_EXIT.length;
  const bodyStart = newline + 3;
  const status = text.lastIndexOf(LEGACY_STATUS, end - LEGACY_STATUS.length);
  if (status < bodyStart) return null;
  const rest = text.slice(status + LEGACY_STATUS.length, end).trim();
  if (rest && !(rest.startsWith("# BEGIN fieldbook:hook:") && /\n# END fieldbook:hook:[a-z-]+$/.test(rest) && /^# BEGIN fieldbook:hook:[a-z-]+\n/.test(rest))) return null;
  return `${text.slice(0, newline)}\n${text.slice(bodyStart, status)}\n`;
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
    `fieldbook_original="$(dirname "$0")/${ORIGINALS}/${hook}"`,
    "fieldbook_status=0",
    `if [ -x "$fieldbook_original" ]; then "$fieldbook_original" "$@"; fieldbook_status=$?; fi`,
    managed,
    `exit "$fieldbook_status"`,
    "",
  ].join("\n");
}

/** The command a hook runs. Resolution order is deliberate: the installed
 *  binary first, then `fieldbook` on PATH. No PATH is baked into the
 *  hook: a PATH entry pasted into shell text can carry quotes and $( ),
 *  and an install-time PATH says nothing about the one a commit runs
 *  with. The PATH result is used only when it is absolute and its
 *  physical directory is outside the work tree, so a relative entry
 *  (node_modules/.bin) or a repository-shipped bin folder never runs.
 *  There is no package-runner
 *  fallback: the bare npm name "fieldbook" belongs to an unrelated
 *  package, and running it on every commit would execute foreign code.
 *
 *  The store is baked in so a commit made from a shell without
 *  FIELDBOOK_STORE still lands in the store the hook was installed for.
 *  install() passes it through validateStore, which limits it to
 *  characters that need no shell escaping. */
function script(hook: HookName, bin: string, store: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  return [
    `fieldbook_bin=${quote(bin)}`,
    `if [ -x "$fieldbook_bin" ]; then`,
    `  "$fieldbook_bin" hook ${hook} --store "${store}" "$@" || true`,
    "else",
    "  fieldbook_bin=$(command -v fieldbook 2>/dev/null || true)",
    "  fieldbook_root=$(git rev-parse --show-toplevel 2>/dev/null || true)",
    `  case "$fieldbook_root" in /*) fieldbook_root=$(cd "$fieldbook_root" 2>/dev/null && pwd -P || true) ;; *) fieldbook_root= ;; esac`,
    "  fieldbook_links=0",
    "  while [ -n \"$fieldbook_bin\" ] && [ -L \"$fieldbook_bin\" ] && [ \"$fieldbook_links\" -lt 40 ]; do",
    "    fieldbook_link=$(readlink \"$fieldbook_bin\" 2>/dev/null || true)",
    `    case "$fieldbook_link" in /*) fieldbook_bin="$fieldbook_link" ;; "") fieldbook_bin= ;; *) fieldbook_bin="$(dirname "$fieldbook_bin")/$fieldbook_link" ;; esac`,
    "    fieldbook_links=$((fieldbook_links + 1))",
    "  done",
    `  if [ "$fieldbook_links" -ge 40 ]; then fieldbook_bin=; fi`,
    "  fieldbook_dir=",
    `  case "$fieldbook_bin" in /*) fieldbook_dir=$(cd "$(dirname "$fieldbook_bin")" 2>/dev/null && pwd -P || true); fieldbook_bin="$fieldbook_dir/$(basename "$fieldbook_bin")" ;; esac`,
    `  case "$fieldbook_dir" in ""|"$fieldbook_root"|"$fieldbook_root"/*) ;; *) "$fieldbook_bin" hook ${hook} --store "${store}" "$@" || true ;; esac`,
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
    const read = await readHook(path);
    if (read.opaque) { out.push({ hook, action: "skipped", path, reason: `${hook} is too large or is not valid UTF-8` }); continue; }
    const onDisk = read.text;
    let existing = onDisk;
    const m = blocks.markers(`hook:${hook}`, "hash");
    // An original moved aside by an earlier release, next to the hook,
    // moves into ORIGINALS. Only a hook that calls it and carries the
    // block is migrated: that hook is rewritten below to call the new
    // path, so the move never leaves a hook pointing at nothing.
    const oldOriginal = `${path}${ORIGINAL}`;
    if (blocks.has(existing, m) && existing.includes(`${hook}${ORIGINAL}`) && (await lstatOrNull(oldOriginal)) && !(await lstatOrNull(originalPath(dir, hook)))) {
      await moveOriginal(oldOriginal, originalPath(dir, hook));
      existing = existing.replace(`${hook}${ORIGINAL}`, `${ORIGINALS}/${hook}`);
    }
    const legacy = legacyOriginal(existing);
    if (opts.existingOnly && !(legacy !== null && existing.includes(m.begin)) && !blocks.has(existing, m)) continue;

    if (legacy !== null && info) {
      // Undo the broken wrap, then install the way a non-shell hook is
      // installed now: the original moves aside, unchanged, and is called.
      const original = originalPath(dir, hook);
      if (await lstatOrNull(original)) { out.push({ hook, action: "skipped", path, reason: `${ORIGINALS}/${hook} already exists next to a hook the previous release wrapped; restore the original by hand` }); continue; }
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
      const original = originalPath(dir, hook);
      if ((!info.isFile() && !info.isSymbolicLink()) || (await lstatOrNull(original))) { out.push({ hook, action: "skipped", path }); continue; }
      await moveOriginal(path, original);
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
    if (had && next === onDisk) { out.push({ hook, action: "unchanged", path }); continue; }
    await atomicWrite(path, next);
    await chmod(path, 0o755);
    out.push({ hook, action: had ? (blocks.has(existing, m) ? "updated" : "wrapped") : "created", path });
  }
  if (within(await real(root), await real(dir)) && !within(await real(join(root, ".git")), await real(dir))) {
    for (const result of out) result.warning = "hooks are inside the work tree; the hook files contain the absolute Fieldbook binary path";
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
    const read = await readHook(path);
    if (read.opaque) { out.push({ hook, path, installed: false, store: null, reason: `${hook} is too large or is not valid UTF-8` }); continue; }
    const text = read.text;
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
  if (await hooksPathReason(root, dir)) return removed;
  for (const hook of HOOKS) {
    const path = join(dir, hook);
    const text = await hookText(path);
    const m = blocks.markers(`hook:${hook}`, "hash");
    const legacy = legacyOriginal(text);
    if (legacy === null && !blocks.has(text, m)) continue;
    const original = originalPath(dir, hook);
    const oldOriginal = `${path}${ORIGINAL}`;
    // A hook that only calls a moved-aside original gets the original back,
    // exactly as it was: same bytes, same mode, still a link if it was one.
    if (text.includes(`${ORIGINALS}/${hook}`) && (await lstatOrNull(original))) await moveOriginal(original, path);
    else if (text.includes(`${hook}${ORIGINAL}`) && (await lstatOrNull(oldOriginal))) await moveOriginal(oldOriginal, path);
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

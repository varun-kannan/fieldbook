/** Where everything lives. */
import { join, posix, sep, win32, isAbsolute } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { repoRoot } from "./util/sh.ts";
import { die } from "./util/term.ts";
import { LOCK_FILES } from "./util/fs.ts";

export const STORE = ".fieldbook";

export type Layout = {
  root: string; store: string; config: string; index: string; state: string;
  bank: string; logs: string; hot: string; digest: string; pending: string; sources: string;
  /** The store relative to the root, always with forward slashes. It is
   *  what rules, hooks and generated text refer to. */
  storePath: string;
};

/** The store a command should use: `--store` wins over FIELDBOOK_STORE,
 *  which wins over the default. The value is unvalidated here. */
export function requestedStore(argv: string[] = []): string {
  return flagValue(argv, "--store") ?? process.env.FIELDBOOK_STORE ?? STORE;
}

/** A value that looks like a flag is another flag the caller forgot to
 *  give a value before (`--store --yes`), never the value itself. */
const isFlagLike = (value: string) => value.startsWith("-");

/** Read `--name value` or `--name=value`. A missing or flag-like value
 *  reads as "", which callers reject. */
export function flagValue(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = arg === name ? (argv[i + 1] ?? "") : arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : undefined;
    if (value !== undefined) return isFlagLike(value) ? "" : value;
  }
  return undefined;
}

/** Drop the global flags so commands never see them as positional
 *  arguments (a search query, a hook's message file). */
export function stripGlobalFlags(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--store" || arg === "--targets" || arg === "--rules") {
      if (i + 1 < argv.length && !isFlagLike(argv[i + 1]!)) i++;
      continue;
    }
    if (arg.startsWith("--store=") || arg.startsWith("--targets=") || arg.startsWith("--rules=")) continue;
    out.push(arg);
  }
  return out;
}

// The store path is written into a shell hook and into Markdown, so the
// character set is kept to what needs no quoting anywhere.
const SAFE_STORE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Validate a store path against the repository root and return it
 *  normalized. With no `..` and no symlinked component, the path can only
 *  name a directory physically inside the repository. */
export async function validateStore(root: string, value: string): Promise<string> {
  const raw = value.trim();
  if (!raw || isAbsolute(raw) || posix.isAbsolute(raw) || win32.isAbsolute(raw)) {
    throw new Error(`Store path must be relative to the repository root, got "${value}".`);
  }
  const norm = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const parts = norm.split("/");
  if (parts.includes("..")) throw new Error(`Store path must stay inside the repository; "${value}" contains "..".`);
  if (!norm || parts.some((p) => p === "." || p === "") || !SAFE_STORE.test(norm)) {
    throw new Error(`Store path "${value}" may use only letters, digits, ".", "-", "_" and "/", and must name a subdirectory.`);
  }
  // Case-insensitive filesystems (APFS, NTFS) treat .GIT as .git.
  if (parts[0]!.toLowerCase() === ".git") throw new Error("Store path must not be inside .git.");
  if (norm.startsWith("-")) throw new Error(`Store path "${value}" must not start with "-", which reads as a flag in the git hooks.`);

  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try { info = await lstat(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    const at = parts.slice(0, i + 1).join("/");
    if (info.isSymbolicLink()) throw new Error(`Store path "${norm}" passes through a symlink at ${at}. Use a real directory.`);
    if (!info.isDirectory()) throw new Error(`Store path "${norm}" passes through ${at}, which is not a directory.`);
  }
  return norm;
}

export function layoutFor(root: string, storePath = STORE): Layout {
  const path = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\") ? win32 : posix;
  const store = path.join(root, ...storePath.split("/"));
  return {
    root, store, storePath,
    config: path.join(store, "config.yml"),
    index: path.join(store, "index.json"),
    state: path.join(store, ".state.json"),
    bank: path.join(store, "bank"),
    logs: path.join(store, "logs"),
    hot: path.join(store, "logs", "hot"),
    digest: path.join(store, "logs", "digest"),
    pending: path.join(store, "pending.json"),
    sources: path.join(store, "sources.json"),
  };
}

/** Refuse a store that holds a symlink or anything other than files and
 *  directories, at any depth. A store can arrive in a clone, and a link
 *  in it (bank/ pointing elsewhere, a log file pointing at a secret)
 *  would send every later write, or read, outside the repository. */
export async function assertStoreTree(store: string, storePath: string): Promise<void> {
  const visit = async (dir: string, rel: string): Promise<void> => {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const item of items) {
      const at = `${rel}/${item.name}`;
      // withLock never follows the lock paths and removes anything there
      // that is not a regular file; doctor reports them.
      if (dir === store && (LOCK_FILES as readonly string[]).includes(item.name)) continue;
      if (item.isSymbolicLink()) throw new Error(`The store contains a symlink at ${at}. fieldbook will not read or write through it; replace it with a real file or directory.`);
      if (item.isDirectory()) await visit(join(dir, item.name), at);
      else if (!item.isFile()) throw new Error(`The store contains ${at}, which is not a regular file or directory. Remove it and run again.`);
    }
  };
  await visit(store, storePath);
}

/** The narrow check the commit hooks make: only the paths they read or
 *  write (config, state, logs/, logs/hot/ and the entries directly in
 *  it). A link elsewhere in the store, say in bank/, is for sync and
 *  doctor to refuse; walking the whole tree on every commit would cost
 *  time in a store with thousands of logs. */
export async function assertHookTree(layout: Layout): Promise<void> {
  const checks: [string, "dir" | "file"][] = [
    [layout.store, "dir"], [layout.logs, "dir"], [layout.hot, "dir"], [layout.config, "file"], [layout.state, "file"],
  ];
  for (const [path, kind] of checks) {
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const at = `${layout.storePath}${path.slice(layout.store.length).split(sep).join("/")}`;
    if (info.isSymbolicLink()) throw new Error(`The store contains a symlink at ${at}. fieldbook will not read or write through it; replace it with a real ${kind === "dir" ? "directory" : "file"}.`);
    if (kind === "dir" ? !info.isDirectory() : !info.isFile()) throw new Error(`The store contains ${at}, which is not a ${kind === "dir" ? "directory" : "regular file"}.`);
  }
  let items;
  try { items = await readdir(layout.hot, { withFileTypes: true }); } catch { return; }
  for (const item of items) {
    const at = `${layout.storePath}/logs/hot/${item.name}`;
    if (item.isSymbolicLink()) throw new Error(`The store contains a symlink at ${at}. fieldbook will not read or write through it; replace it with a real file.`);
    if (!item.isFile() && !item.isDirectory()) throw new Error(`The store contains ${at}, which is not a regular file or directory. Remove it and run again.`);
  }
}

/** The layout for the requested store, validated, its contents included. */
export async function storeLayout(root: string, argv: string[] = []): Promise<Layout> {
  const layout = layoutFor(root, await validateStore(root, requestedStore(argv)));
  await assertStoreTree(layout.store, layout.storePath);
  return layout;
}

export async function findRoot(): Promise<string | null> {
  return repoRoot();
}

/** Resolve the layout or exit with a useful message. */
export async function requireLayout(): Promise<Layout> {
  const root = await findRoot();
  if (!root) die("Not inside a git repository. fieldbook stores its memory alongside your code.");
  const layout = await storeLayout(root);
  const exists = await Bun.file(layout.config).exists();
  if (!exists) die(`No fieldbook store at ${layout.storePath}/. Run ${"`"}fieldbook init${"`"} in ${root}.`);
  return layout;
}

/** Where the compiled binary is installed so git hooks can call it by
 *  absolute path. Hooks must never depend on package resolution or a
 *  network round-trip: that cost lands on every single commit. */
export function binHome(): string {
  return process.env.FIELDBOOK_HOME ?? join(homedir(), ".fieldbook");
}
export function binPath(): string {
  return join(binHome(), "bin", process.platform === "win32" ? "fieldbook.exe" : "fieldbook");
}

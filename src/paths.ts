/** Where everything lives. */
import { join, posix, win32, isAbsolute } from "node:path";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { repoRoot } from "./util/sh.ts";
import { die } from "./util/term.ts";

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
  if (parts[0] === ".git") throw new Error("Store path must not be inside .git.");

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

/** The layout for the requested store, validated. */
export async function storeLayout(root: string, argv: string[] = []): Promise<Layout> {
  return layoutFor(root, await validateStore(root, requestedStore(argv)));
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

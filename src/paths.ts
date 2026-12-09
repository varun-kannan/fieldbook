/** Where everything lives. */
import { join, posix, win32 } from "node:path";
import { homedir } from "node:os";
import { repoRoot } from "./util/sh.ts";
import { die } from "./util/term.ts";

export const STORE = ".fieldbook";

export type Layout = {
  root: string; store: string; config: string; index: string; state: string;
  bank: string; logs: string; hot: string; digest: string; pending: string;
};

export function layoutFor(root: string): Layout {
  const path = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\") ? win32 : posix;
  const store = path.join(root, STORE);
  return {
    root, store,
    config: path.join(store, "config.yml"),
    index: path.join(store, "index.json"),
    state: path.join(store, ".state.json"),
    bank: path.join(store, "bank"),
    logs: path.join(store, "logs"),
    hot: path.join(store, "logs", "hot"),
    digest: path.join(store, "logs", "digest"),
    pending: path.join(store, "pending.json"),
  };
}

export async function findRoot(): Promise<string | null> {
  return repoRoot();
}

/** Resolve the layout or exit with a useful message. */
export async function requireLayout(): Promise<Layout> {
  const root = await findRoot();
  if (!root) die("Not inside a git repository. fieldbook stores its memory alongside your code.");
  const layout = layoutFor(root);
  const exists = await Bun.file(layout.config).exists();
  if (!exists) die(`No fieldbook store here. Run ${"`"}fieldbook init${"`"} in ${root}.`);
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

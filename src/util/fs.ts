import { chmod, lstat, mkdir, open, readFile, rename, rm, utimes } from "node:fs/promises";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { utf8 } from "./text.ts";
import { gitOk } from "./sh.ts";

export function atomicTempPath(path: string, id: string = crypto.randomUUID(), pid = process.pid): string {
  const style = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? win32 : posix;
  return style.join(style.dirname(path), `.${style.basename(path)}.${pid}.${id}.tmp`);
}

/** Refuse a path inside `root` that runs through a symlink, or through
 *  anything but directories to a regular file. A repository can ship a
 *  link at any level (`.cursor`, `AGENTS.md`, `package.json`), and
 *  following one reads or writes outside the repository. Components that
 *  do not exist yet are fine: whatever creates them makes real ones.
 *  `leaf` says what the last component must be when it exists. */
export async function assertNoLinks(root: string, path: string, leaf: "file" | "dir" = "file"): Promise<void> {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} is outside the repository at ${root}.`);
  const parts = rel.split(sep).filter(Boolean);
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try { info = await lstat(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const at = parts.slice(0, i + 1).join("/");
    const wantFile = i === parts.length - 1 && leaf === "file";
    if (info.isSymbolicLink()) throw new Error(`${at} is a symlink. fieldbook does not read or write through links in a repository; replace it with a real ${wantFile ? "file" : "directory"}.`);
    if (!wantFile && !info.isDirectory()) throw new Error(`${at} is not a directory.`);
    if (wantFile && !info.isFile()) throw new Error(`${at} is not a regular file.`);
  }
}

/** A repository file's text, or null when it is missing, reached through
 *  a link, not a regular file, larger than `maxBytes`, or hard-linked
 *  (its other name may be outside the repository, and scanned text can
 *  land in committed output). For scanned inputs, where any of those
 *  simply means there is nothing to read. */
export async function readInRepo(root: string, path: string, maxBytes = 1_000_000): Promise<string | null> {
  try { await assertNoLinks(root, path); } catch { return null; }
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink > 1 || info.size > maxBytes) return null;
    return utf8(await Bun.file(path).arrayBuffer());
  } catch { return null; }
}

/** Whether a regular file sits at `path`, reached without a link. */
export async function isRepoFile(root: string, path: string): Promise<boolean> {
  try { await assertNoLinks(root, path); return (await lstat(path)).isFile(); } catch { return false; }
}

/** Write through a sibling temp file and a rename. With `root`, the path
 *  is checked for links first, so neither the temp file nor the rename
 *  can land outside the repository. The replaced file's permissions are
 *  kept: a rewrite must not turn an executable hook into a plain file. */
export async function atomicWrite(path: string, content: string | Uint8Array, root?: string): Promise<void> {
  if (root !== undefined) await assertNoLinks(root, path);
  const style = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? win32 : posix;
  await mkdir(style.dirname(path), { recursive: true });
  const tmp = atomicTempPath(path);
  try {
    await Bun.write(tmp, content);
    const mode = await regularMode(path);
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function regularMode(path: string): Promise<number | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() ? info.mode & 0o7777 : undefined;
  } catch { return undefined; }
}

/** The lock and its reclaim marker, relative to the store. */
export const LOCK_FILES = [".write.lock", ".write.lock.reclaim"] as const;

/** Lock paths holding anything but an untracked regular file. This code
 *  only ever creates untracked regular files there, so a link, a
 *  directory or a file git tracks arrived with the repository (a
 *  teammate committed it, a pull brought it) and nothing holds it. */
export async function foreignLocks(store: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of LOCK_FILES) {
    let info;
    try { info = await lstat(join(store, name)); } catch { continue; }
    if (!info.isFile() || (await gitOk("-C", store, "ls-files", "--error-unmatch", "--", name))) found.push(join(store, name));
  }
  return found;
}

/** Remove foreign lock paths without following them: rm on a link
 *  removes the link itself. */
export async function clearForeignLocks(store: string): Promise<string[]> {
  const found = await foreignLocks(store);
  for (const path of found) await rm(path, { recursive: true, force: true });
  return found;
}

/** Thrown when the lock is still held at the deadline. */
export class LockTimeout extends Error {}

export async function withLock<T>(store: string, work: () => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
  const path = join(store, ".write.lock");
  const reclaimPath = `${path}.reclaim`;
  await mkdir(store, { recursive: true });
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const token = `${process.pid}:${crypto.randomUUID()}`;

  for (;;) {
    try {
      const handle = await open(path, "wx");
      try { await handle.writeFile(token); } finally { await handle.close(); }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EISDIR") throw error;
      if (Date.now() >= deadline) throw new LockTimeout(`Another fieldbook process is writing to ${store} (${path} is held).`);
      await reclaimStaleLock(path, reclaimPath);
      await Bun.sleep(20);
    }
  }

  // Refreshing the lease lets legitimate operations run indefinitely without looking stale.
  const heartbeat = setInterval(() => void refreshLock(path, token), 30_000);
  heartbeat.unref();
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    await removeOwnedLock(path, reclaimPath, token);
  }
}

const staleAfterMs = 120_000;
// A lock file is created empty and gets its token a moment later, so only
// an empty file older than this belongs to a writer that died in between.
const emptyGraceMs = 5_000;
const reclaimStaleAfterMs = 30_000;

/** Whether a lock token names a running process. A token this code did
 *  not write (a file shipped in a repository, say) has no owner. Null
 *  means the token is still being written. EPERM means the pid belongs
 *  to another user (pid 1, say): a fieldbook run by this user cannot be
 *  that process, so the lock is not held by one of ours. */
function ownerAlive(token: string): boolean | null {
  if (!token) return null;
  const pid = Number(/^(\d+):/.exec(token)?.[1]);
  // kill(0 or a negative pid) addresses a process group, never one owner.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function isStale(snap: { token: string; mtimeMs: number }): boolean {
  const age = Date.now() - snap.mtimeMs;
  const alive = ownerAlive(snap.token);
  if (alive === null) return age > emptyGraceMs;
  return !alive || age > staleAfterMs;
}

/** Remove a reclaim marker no live process holds: anything but a regular
 *  file (this code never makes one), or one whose writer is gone. */
async function clearStaleReclaim(reclaimPath: string): Promise<void> {
  const snap = await lockSnapshot(reclaimPath);
  if (!snap) return;
  const age = Date.now() - snap.mtimeMs;
  if (!snap.regular || age > reclaimStaleAfterMs || (ownerAlive(snap.token) === false && age > 2_000)) {
    await rm(reclaimPath, { recursive: true, force: true });
  }
}

async function reclaimStaleLock(path: string, reclaimPath: string): Promise<void> {
  await clearStaleReclaim(reclaimPath);
  const claim = `${process.pid}:${crypto.randomUUID()}`;
  let handle;
  try {
    handle = await open(reclaimPath, "wx");
    await handle.writeFile(claim);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EISDIR") throw error;
    return;
  } finally {
    await handle?.close();
  }

  try {
    const first = await lockSnapshot(path);
    if (!first) return;
    // A directory, link or other non-file at the lock path was never
    // written by this code, so nothing holds it.
    if (!first.regular) { await rm(path, { recursive: true, force: true }); return; }
    if (!isStale(first)) return;
    const second = await lockSnapshot(path);
    if (!second || second.token !== first.token || second.mtimeMs !== first.mtimeMs) return;
    const aside = `${path}.${crypto.randomUUID()}.stale`;
    await rename(path, aside);
    await rm(aside, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    await removeIfOwned(reclaimPath, claim);
  }
}

async function lockSnapshot(path: string): Promise<{ token: string; mtimeMs: number; regular: boolean } | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return { token: "", mtimeMs: info.mtimeMs, regular: false };
    return { token: await readFile(path, "utf8"), mtimeMs: info.mtimeMs, regular: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function refreshLock(path: string, token: string): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) !== token) return;
    const now = new Date();
    await utimes(path, now, now);
  } catch { /* cleanup or reclaim won the race */ }
}

/** Release the lock once no reclaim is in flight. The wait is bounded: a
 *  marker nobody removes (a crashed reclaimer, a directory committed to
 *  the repository) must not hang a command, or a commit, forever. */
async function removeOwnedLock(path: string, reclaimPath: string, token: string): Promise<void> {
  const until = Date.now() + 2_000;
  while (Date.now() < until && (await lockSnapshot(reclaimPath))) {
    await clearStaleReclaim(reclaimPath);
    await Bun.sleep(5);
  }
  await removeIfOwned(path, token);
}

async function removeIfOwned(path: string, token: string): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) === token) await rm(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EISDIR") throw error;
  }
}

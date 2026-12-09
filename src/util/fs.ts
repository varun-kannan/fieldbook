import { mkdir, open, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

export function atomicTempPath(path: string, id: string = crypto.randomUUID(), pid = process.pid): string {
  const style = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? win32 : posix;
  return style.join(style.dirname(path), `.${style.basename(path)}.${pid}.${id}.tmp`);
}

export async function atomicWrite(path: string, content: string | Uint8Array): Promise<void> {
  const style = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? win32 : posix;
  await mkdir(style.dirname(path), { recursive: true });
  const tmp = atomicTempPath(path);
  try {
    await Bun.write(tmp, content);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function withLock<T>(store: string, work: () => Promise<T>): Promise<T> {
  const path = join(store, ".write.lock");
  const reclaimPath = `${path}.reclaim`;
  await mkdir(store, { recursive: true });
  const deadline = Date.now() + 10_000;
  const token = `${process.pid}:${crypto.randomUUID()}`;

  for (;;) {
    try {
      const handle = await open(path, "wx");
      try { await handle.writeFile(token); } finally { await handle.close(); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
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

async function reclaimStaleLock(path: string, reclaimPath: string): Promise<void> {
  const claim = `${process.pid}:${crypto.randomUUID()}`;
  let handle;
  try {
    handle = await open(reclaimPath, "wx");
    await handle.writeFile(claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return;
  } finally {
    await handle?.close();
  }

  try {
    const first = await lockSnapshot(path);
    if (!first || Date.now() - first.mtimeMs <= staleAfterMs) return;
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

async function lockSnapshot(path: string): Promise<{ token: string; mtimeMs: number } | undefined> {
  try {
    const [token, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { token, mtimeMs: info.mtimeMs };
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

async function removeOwnedLock(path: string, reclaimPath: string, token: string): Promise<void> {
  while (await exists(reclaimPath)) await Bun.sleep(5);
  await removeIfOwned(path, token);
}

async function removeIfOwned(path: string, token: string): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) === token) await rm(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

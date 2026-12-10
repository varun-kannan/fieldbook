/** Moving a store, and the repository files that name it.
 *
 *  A store moves when a caller asks for a location other than the default
 *  and a default `.fieldbook/` store already exists. The move is copy,
 *  verify, rename, then delete, so at every instant at least one complete
 *  copy exists:
 *
 *  1. copy the old store into a staging directory beside the new location
 *  2. compare every file's content hash against the original
 *  3. write a marker into the staging copy recording that inventory, and
 *     one into the old store naming the destination
 *  4. rename the staging directory into place (atomic on one filesystem)
 *  5. delete the old store, update references, delete the marker
 *
 *  An interruption before step 4 leaves only a staging directory, which
 *  the next run discards. An interruption after it leaves the marker,
 *  which the next run uses to finish the job, deleting the old store only
 *  if it still matches what was copied.
 *
 *  The marker sits in a directory a repository can ship, so nothing in it
 *  is trusted: the paths always come from the current request, and the
 *  deletion check compares the old store with the copy actually on disk. */
import { cp, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { layoutFor, STORE, validateStore, type Layout } from "./paths.ts";
import { TARGETS } from "./rules/inject.ts";
import * as hooks from "./hooks/install.ts";
import * as blocks from "./util/blocks.ts";
import { assertNoLinks, atomicWrite, readInRepo } from "./util/fs.ts";
import { warn } from "./util/term.ts";
import { utf8 } from "./util/text.ts";

const MARKER = ".migrating.json";
type Marker = { from: string; to: string; inventory: Record<string, string> };

/** Test seams: the two points where an interruption matters, and the gap
 *  between reading the old store and copying it, where a writer can land. */
export type MigrationHooks = {
  afterInventory?: (attempt: number) => Promise<void> | void;
  afterCopy?: () => Promise<void> | void;
  afterRename?: () => Promise<void> | void;
};

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** A directory with anything in it. An empty directory is not a store,
 *  so a caller that pre-creates the target folder is not refused. */
async function holdsStore(path: string): Promise<boolean> {
  let info;
  try { info = await lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error(`${path} is a symlink. Fieldbook will not move a store through a link; replace it with a real directory.`);
  return info.isDirectory() && (await readdir(path)).length > 0;
}

// Lock files belong to the process holding them, not to the store, and
// an atomicWrite temp file is a write still in flight that becomes a real
// file (or vanishes) a moment later.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ATOMIC_TEMP = new RegExp(`^\\..+\\.\\d+\\.${UUID}\\.tmp$`);
const isLock = (name: string) => name.startsWith(".write.lock") || ATOMIC_TEMP.test(name);

type Transform = (rel: string, bytes: ArrayBuffer) => ArrayBuffer | string;

/** Every file under `dir` with a content hash, optionally of the content
 *  after `transform`. The marker at the top is migration state, not data. */
async function inventory(dir: string, transform?: Transform): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const visit = async (at: string): Promise<void> => {
    for (const item of await readdir(at, { withFileTypes: true })) {
      const path = join(at, item.name);
      const rel = relative(dir, path).split("\\").join("/");
      if (item.isSymbolicLink()) throw new Error(`The store contains a symlink (${rel}), so it cannot be moved safely.`);
      if (item.isDirectory()) await visit(path);
      else if (item.isFile() && !isLock(item.name) && rel !== MARKER) {
        const bytes = await Bun.file(path).arrayBuffer();
        const content = transform ? transform(rel, bytes) : bytes;
        out.set(rel, Bun.hash(typeof content === "string" ? new TextEncoder().encode(content) : content).toString(16));
      }
    }
  };
  await visit(dir);
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replace references to one store path with another. The lookbehind
 *  keeps `~/.fieldbook/bin` and `$HOME/.fieldbook` (the binary home, not
 *  the store) untouched. */
export function rewriteStorePath(text: string, from: string, to: string): string {
  // A function replacement, so `$&` or `$'` in a path is inserted as is.
  return text.replace(new RegExp(`(?<![\\w.~/$-])${escapeRe(from)}/`, "g"), () => `${to}/`);
}

const GENERATED = /(<!-- BEGIN fieldbook:(generated:[^ ]+) -->)([\s\S]*?)(<!-- END fieldbook:\2 -->)/g;

/** Rewrite store references inside generated blocks only. Prose a person
 *  wrote around them may mention the old path on purpose. */
export function rewriteGeneratedBlocks(text: string, from: string, to: string): string {
  return text.replace(GENERATED, (_, begin: string, _name: string, body: string, end: string) => `${begin}${rewriteStorePath(body, from, to)}${end}`);
}

const isBankText = (rel: string) => rel.startsWith("bank/") && rel.endsWith(".md");

/** What a store file becomes in the copy. The deletion check applies it to
 *  the old store, so it is derived from the copy itself, never a record. */
function migrated(rel: string, bytes: ArrayBuffer, to: string): ArrayBuffer | string {
  if (!isBankText(rel)) return bytes;
  const text = new TextDecoder().decode(bytes);
  const next = rewriteGeneratedBlocks(text, STORE, to);
  // Unchanged files keep their exact bytes, even ones that are not UTF-8.
  return next === text ? bytes : next;
}

async function rewriteBank(store: string, to: string): Promise<void> {
  const bank = join(store, "bank");
  if (!(await exists(bank))) return;
  for (const rel of await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: bank }))) {
    const path = join(bank, rel);
    const bytes = await Bun.file(path).arrayBuffer();
    const next = migrated(`bank/${rel}`, bytes, to);
    if (typeof next === "string") await atomicWrite(path, next);
  }
}

/** True while the process that wrote `lockPath` is running. A missing or
 *  unreadable lock has no live owner. */
async function ownerAlive(lockPath: string): Promise<boolean> {
  let pid: number;
  try { pid = Number((await readFile(lockPath, "utf8")).split(":")[0]); } catch { return false; }
  // kill(0 or a negative pid) addresses a process group, never one owner.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove staging directories (and their locks) left by killed moves to
 *  `target`. Only exact stage names are touched, and a stage whose lock
 *  names a running process belongs to a move still in progress. */
async function removeStaleStages(target: Layout): Promise<void> {
  const parent = dirname(target.store);
  let names: string[] = [];
  try { names = await readdir(parent); } catch { return; }
  const stageName = new RegExp(`^\\.${escapeRe(basename(target.store))}\\.migrate-${UUID}(\\.lock)?$`);
  for (const name of names) {
    const match = stageName.exec(name);
    if (!match) continue;
    const stage = join(parent, match[1] ? name.slice(0, -".lock".length) : name);
    if (await ownerAlive(`${stage}.lock`)) continue;
    await rm(join(parent, name), { recursive: true, force: true });
  }
}

/** Warn when the old store names a destination other than `target` that
 *  still holds an unfinished move: that copy would otherwise sit there,
 *  marker and all, with nothing ever finishing or reporting it. */
async function warnUnfinished(root: string, target: Layout): Promise<void> {
  let to: unknown;
  try { to = ((await Bun.file(join(root, STORE, MARKER)).json()) as { to?: unknown }).to; } catch { return; }
  if (typeof to !== "string" || to === target.storePath) return;
  try { to = await validateStore(root, to); } catch { return; }
  const dest = layoutFor(root, to as string);
  if (!(await exists(join(dest.store, MARKER)))) return;
  warn(`Found an unfinished move from ${STORE}/ to ${dest.storePath}/, which holds a full copy of the store. Run with --store ${dest.storePath} to finish it, or delete ${dest.storePath}/ if you do not want it.`);
}

/** The marker left by a move to `target`, or null. A marker that does not
 *  describe exactly this move (from the default store to this target) or
 *  has any other shape is ignored: its paths would otherwise reach the
 *  hooks and the gitignore. */
async function readMarker(target: Layout): Promise<Marker | null> {
  const path = join(target.store, MARKER);
  if (!(await exists(path))) return null;
  let value: unknown;
  try { value = await Bun.file(path).json(); } catch { value = null; }
  const m = value as Partial<Marker> | null;
  const inv = m?.inventory;
  const valid = m !== null && typeof m === "object" && m.from === STORE && m.to === target.storePath
    && inv !== null && typeof inv === "object" && !Array.isArray(inv) && Object.values(inv).every((h) => typeof h === "string");
  if (!valid) {
    warn(`Ignoring ${target.storePath}/${MARKER}: it does not describe a move from ${STORE}/ to ${target.storePath}/.`);
    return null;
  }
  return m as Marker;
}

/** Move a default `.fieldbook/` store to `target` when one exists there.
 *  Returns the one line to print, or null when nothing moved. */
export async function migrateStore(root: string, target: Layout, seams: MigrationHooks = {}): Promise<string | null> {
  await warnUnfinished(root, target);
  if (target.storePath === STORE) return null;
  const old = layoutFor(root, STORE);
  await removeStaleStages(target);

  const pending = await readMarker(target);
  if (pending) return finish(root, old, target, Object.keys(pending.inventory).length);

  const oldHas = await holdsStore(old.store);
  const newHas = await holdsStore(target.store);
  if (oldHas && newHas) {
    throw new Error(`Found a Fieldbook store at both ${STORE}/ and ${target.storePath}/. Refusing to merge them: keep one, move the other out of the repository, and run again.`);
  }
  if (!oldHas) return null;

  // No store lock is taken: a lock left by a killed run would block the
  // resume for minutes. A write that lands in the old store after the
  // copy is caught instead, because finish() re-checks the old store
  // against the copy immediately before deleting it.
  const stage = join(dirname(target.store), `.${basename(target.store)}.migrate-${crypto.randomUUID()}`);
  const stageLock = `${stage}.lock`;
  const pointer = join(old.store, MARKER);
  let original = new Map<string, string>();
  await mkdir(dirname(target.store), { recursive: true });
  // The lock exists before the stage does, so no other run can see the
  // stage without an owner and remove it mid-copy.
  const lock = await open(stageLock, "wx");
  try { await lock.writeFile(`${process.pid}:${crypto.randomUUID()}`); } finally { await lock.close(); }
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        original = await inventory(old.store);
        await seams.afterInventory?.(attempt);
        await cp(old.store, stage, { recursive: true, errorOnExist: true, force: false, filter: (src) => !isLock(basename(src)) && src !== pointer });
        const copied = await inventory(stage);
        if (copied.size === original.size && [...original].every(([path, hash]) => copied.get(path) === hash)) break;
      } catch (error) {
        // A file that vanished mid-read is a writer at work, not a fault.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await rm(stage, { recursive: true, force: true });
      // One retry covers a single write landing mid-copy; a store that is
      // still changing has a live writer, which the move must not race.
      if (attempt === 2) throw new Error(`The store at ${STORE}/ changed while it was being copied to ${target.storePath}/, so the copy could not be verified. Something is still writing to it (a commit hook or another fieldbook command). The original store was left untouched; run the command again once that has finished.`);
    }
    await rewriteBank(stage, target.storePath);
    const marker: Marker = { from: STORE, to: target.storePath, inventory: Object.fromEntries(original) };
    await atomicWrite(join(stage, MARKER), JSON.stringify(marker, null, 2));
    await seams.afterCopy?.();
    await atomicWrite(pointer, JSON.stringify({ to: target.storePath }, null, 2));
    // rmdir only succeeds on an empty directory, which holdsStore allowed.
    if (await exists(target.store)) await rmdir(target.store);
    await rename(stage, target.store);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    await rm(pointer, { force: true });
    throw error;
  } finally {
    await rm(stageLock, { force: true });
  }
  await seams.afterRename?.();
  return finish(root, old, target, original.size);
}

/** Delete the old store if the copy holds all of it, then repoint the
 *  repository. `fallbackCount` is reported when the old store is gone. */
async function finish(root: string, old: Layout, target: Layout, fallbackCount: number): Promise<string> {
  let count = fallbackCount;
  let info;
  try { info = await lstat(old.store); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (info) {
    if (info.isSymbolicLink()) throw new Error(`${STORE} is a symlink. Fieldbook will not finish a move through a link; replace it with a real directory or remove it.`);
    if (!info.isDirectory()) throw new Error(`${STORE} is not a directory, so there is no store there to finish moving. Remove it and run again.`);
    // Anything in the old store that the copy does not hold, byte for
    // byte after the path rewrite, was written after the copy (or never
    // copied at all), and deleting it would lose data.
    const left = await inventory(old.store, (rel, bytes) => migrated(rel, bytes, target.storePath));
    const copy = await inventory(target.store);
    const extra = [...left].filter(([path, hash]) => copy.get(path) !== hash).map(([path]) => path);
    if (extra.length) {
      throw new Error(`An interrupted move left files in ${STORE}/ that ${target.storePath}/ does not have (${extra.slice(0, 3).join(", ")}${extra.length > 3 ? ", ..." : ""}). Refusing to delete them; reconcile the two stores by hand.`);
    }
    count = left.size;
    await rm(old.store, { recursive: true, force: true });
  }
  const updated = await updateReferences(root, STORE, target.storePath);
  await rm(join(target.store, MARKER), { force: true });
  return `Moved store ${STORE}/ to ${target.storePath}/ (${count} file${count === 1 ? "" : "s"}: bank, logs, config, index, state)${updated.length ? `; updated ${updated.join(", ")}` : ""}.`;
}

/** Point the rules blocks, hooks and gitignore at the new store. Only
 *  fieldbook's own managed blocks are rewritten in rules files; text a
 *  person wrote around them is left exactly as it was. */
export async function updateReferences(root: string, from: string, to: string): Promise<string[]> {
  // Both paths end up in a shell hook and in regular expressions; refuse
  // anything validateStore would refuse, whoever the caller is.
  from = await validateStore(root, from);
  to = await validateStore(root, to);
  const updated: string[] = [];
  const rulesFiles: [string, "html" | "hash"][] = [["AGENTS.md", "html"], ...TARGETS.filter((t) => !t.readOnly).map((t): [string, "html" | "hash"] => [t.file, t.comment])];
  for (const [file, comment] of rulesFiles) {
    const path = join(root, file);
    // A rules file behind a link is never read or rewritten.
    const text = await readInRepo(root, path, Number.MAX_SAFE_INTEGER);
    if (text === null) continue;
    const m = blocks.markers("rules", comment);
    const block = blocks.read(text, m);
    if (block === null) continue;
    const next = rewriteStorePath(block, from, to);
    if (next === block) continue;
    await atomicWrite(path, blocks.upsert(text, m, next), root);
    updated.push(file);
  }

  const hookResults = await hooks.install(root, to, { existingOnly: true });
  if (hookResults.some((h) => h.action !== "unchanged")) updated.push("git hooks");

  const gi = join(root, ".gitignore");
  const text = await readInRepo(root, gi, Number.MAX_SAFE_INTEGER);
  if (text !== null) {
    const next = text.replace(new RegExp(`^${escapeRe(from)}/(index\\.json|\\.state\\.json|sources\\.json)$`, "gm"), (_, file: string) => `${to}/${file}`);
    if (next !== text) { await atomicWrite(gi, next, root); updated.push(".gitignore"); }
  }
  return updated;
}

/** Keep fieldbook's derived files out of git. Each line is added only if
 *  missing, so an older install gains the sources sidecar on its next
 *  sync without duplicating what is already there. */
export async function ensureGitignore(root: string, store: string): Promise<void> {
  const path = join(root, ".gitignore");
  try { await assertNoLinks(root, path); } catch (error) {
    warn(`Not updating .gitignore: ${(error as Error).message}`);
    return;
  }
  const f = Bun.file(path);
  const existing = (await f.exists()) ? (f.size <= 1_000_000 ? utf8(await f.arrayBuffer()) : null) : "";
  if (existing === null) { warn("Not updating .gitignore: it is larger than 1 MB or is not valid UTF-8."); return; }
  const lines = existing.split(/\r?\n/);
  const want = [`${store}/index.json`, `${store}/.state.json`, `${store}/sources.json`];
  const missing = want.filter((line) => !lines.includes(line));
  if (!missing.length) return;
  const header = lines.some((line) => line.startsWith("# fieldbook:")) ? [] : [
    "# fieldbook: generated, derivable from the markdown, rebuilt on demand.",
    "# Committing it would conflict on every merge.",
  ];
  await atomicWrite(path, `${existing.trimEnd()}\n\n${[...header, ...missing].join("\n")}\n`.replace(/^\n+/, ""), root);
}

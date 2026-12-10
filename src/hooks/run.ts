/** The two hooks.
 *
 *  The agent writes reasoning before the commit exists. A post-commit
 *  hook has the commit but no reasoning. Neither writer holds both
 *  halves, so the work is split.
 *
 *  Nothing in this file is ever allowed to fail a commit. Every path
 *  returns quietly. A hook that blocks a commit is a hook that gets
 *  deleted, and a deleted hook records nothing at all. */
import { isAbsolute, join } from "node:path";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { assertHookTree, findRoot, layoutFor, requestedStore, validateStore, STORE, type Layout } from "../paths.ts";
import { load } from "../config.ts";
import * as entryMod from "../logs/entry.ts";
import { currentBranch, commitInfo, git } from "../util/sh.ts";
import { redact } from "../redact.ts";
import { isEnriched } from "../logs/digest.ts";
import { note } from "../util/term.ts";
import { atomicWrite, clearForeignLocks, LockTimeout, withLock } from "../util/fs.ts";
import { inline } from "../util/text.ts";

const TRAILER = "Fieldbook-Task";

/** Drop fieldbook's own files from a commit before recording it. The
 *  default store is dropped too, so the commit that moves a store does
 *  not record the old copy's deletion as the change. */
function withoutStore<T extends { files: string[]; added: number; removed: number; stats: { path: string; added: number; removed: number }[] }>(info: T, store: string): T {
  const keep = info.stats.filter((s) => !s.path.startsWith(`${store}/`) && !s.path.startsWith(`${STORE}/`));
  return {
    ...info,
    files: keep.map((s) => s.path),
    stats: keep,
    added: keep.reduce((n, s) => n + s.added, 0),
    removed: keep.reduce((n, s) => n + s.removed, 0),
  };
}
const TRAILER_RE = new RegExp(`^${TRAILER}:\\s*(t-[a-z0-9]+)\\s*$`, "mi");

export function taskFromMessage(msg: string): string | null {
  return TRAILER_RE.exec(msg)?.[1] ?? null;
}

export function safeCommitText(value: string, enabled = true): string {
  return enabled ? redact(value, { entropyWarning: false }).text : value;
}

/** The store for a hook, or null with at most one stderr line saying
 *  why commits are not being recorded. A link at the lock path arrives
 *  with a pull as easily as any other file; it is removed (never
 *  followed) before the store is checked, or every later commit would
 *  go unrecorded without a word. */
async function resolve(opts: { quiet?: boolean } = {}): Promise<{ layout: Layout } | null> {
  const root = await findRoot();
  if (!root) return null;
  let layout: Layout;
  try {
    layout = layoutFor(root, await validateStore(root, requestedStore()));
    await clearForeignLocks(layout.store);
    await assertHookTree(layout);
  } catch (error) {
    // Both hooks run on every commit; only post-commit speaks, so the
    // reason appears once.
    if (!opts.quiet) note(`not recording this commit: ${inline(error instanceof Error ? error.message : String(error))}`);
    return null;
  }
  if (!(await Bun.file(layout.config).exists())) return null;
  return { layout };
}

/** prepare-commit-msg: stamp the open task id into a commit trailer.
 *
 *  The trailer is what links a commit to its reasoning, and it survives
 *  what a SHA does not. A squashed merge collapses ten commits into one
 *  without losing the link; a rebase rewrites every SHA without orphaning
 *  a single entry. */
export async function prepareCommitMsg(argv: string[]): Promise<void> {
  const msgFile = argv[0];
  const source = argv[1] ?? "";
  if (!msgFile) return;
  if (source === "merge" || source === "squash") return;

  const ctx = await resolve({ quiet: true });
  if (!ctx) return;

  const f = Bun.file(msgFile);
  if (!(await f.exists())) return;
  const msg = await f.text();
  const configured = await git("config", "core.commentChar");
  const comment = configured.length === 1 ? configured : "#";
  if (taskFromMessage(splitMessage(msg, comment).head)) return;

  const branch = await currentBranch();
  const open = await entryMod.openTask(ctx.layout, branch);
  if (!open || !entryMod.TASK_ID.test(open.id)) return;

  await atomicWrite(msgFile, withTrailer(msg, `${TRAILER}: ${open.id}`, comment));
}

/** A commit message split into what git keeps and what it strips: the
 *  scissors line `git commit -v` adds (and everything below it, the
 *  diff), and the comment block that ends the template. Lines git
 *  strips are not the end of the message, so a trailer appended after
 *  them is cut away with the diff. */
export function splitMessage(msg: string, comment = "#"): { head: string; tail: string } {
  const marker = `${comment} ------------------------ >8 ------------------------`;
  const scissors = msg.startsWith(marker) ? 0 : msg.indexOf(`\n${marker}`) + 1;
  let at = scissors > 0 || msg.startsWith(marker) ? scissors : msg.length;
  for (;;) {
    const lineStart = at < 2 ? -1 : msg.lastIndexOf("\n", at - 2);
    const line = msg.slice(lineStart + 1, at);
    if (at === 0 || !(line.trim() === "" || line.startsWith(comment))) break;
    at = lineStart + 1;
  }
  return { head: msg.slice(0, at), tail: msg.slice(at) };
}

export function withTrailer(msg: string, trailer: string, comment = "#"): string {
  const { head: raw, tail } = splitMessage(msg, comment);
  const head = raw.trimEnd();
  const sep = /\n\n[A-Za-z-]+:\s/.test(head) || /\n[A-Za-z-]+:\s[^\n]*$/.test(head) ? "\n" : "\n\n";
  return `${head}${sep}${trailer}\n${tail}`;
}

/** post-commit: attach the commit to its entry, or write a skeleton.
 *
 *  Redaction runs here, before anything reaches disk, never as cleanup
 *  afterwards. */
export async function postCommit(): Promise<void> {
  const ctx = await resolve();
  if (!ctx) return;
  const { layout } = ctx;
  // A rebase or an amend replays commits already recorded: recording
  // them again would count their diff twice.
  const reflog = await git("reflog", "-1", "--format=%gs");
  if (reflog.startsWith("rebase") || reflog.startsWith("commit (amend)")) return;
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const path = await git("-C", layout.root, "rev-parse", "--git-path", name);
    if (path) {
      try { await lstat(isAbsolute(path) ? path : join(layout.root, path)); return; } catch { /* no replay state */ }
    }
  }
  const sha = await git("rev-parse", "HEAD");
  const branch = await currentBranch();
  try {
    // A short wait: a commit made during a long sync must not stall for
    // the full lock timeout, and is queued rather than dropped.
    await withLock(layout.store, async () => {
      await recordQueued(layout);
      await postCommitLocked(layout, "HEAD", branch);
    }, { timeoutMs: HOOK_LOCK_MS });
  } catch (error) {
    if (!(error instanceof LockTimeout) || !SHA.test(sha)) throw error;
    await enqueue(layout, sha, branch);
    note(`the store is busy; queued ${sha.slice(0, 7)} for the next commit or sync to record`);
  }
}

const HOOK_LOCK_MS = 1_000;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const QUEUED = /^(\d+)-([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;

/** Commits waiting for the lock live under the git directory, so they
 *  are never part of the tree, never committed, and per worktree. */
async function queueDir(root: string): Promise<string | null> {
  const path = await git("-C", root, "rev-parse", "--git-path", "fieldbook-queue");
  return path ? (isAbsolute(path) ? path : join(root, path)) : null;
}

async function enqueue(layout: Layout, sha: string, branch: string): Promise<void> {
  const dir = await queueDir(layout.root);
  if (dir) await atomicWrite(join(dir, `${Date.now()}-${sha}`), JSON.stringify({ branch }));
}

/** Record the commits queued while another process held the lock, oldest
 *  first. The caller holds the lock. */
export async function recordQueued(layout: Layout): Promise<number> {
  const dir = await queueDir(layout.root);
  if (!dir) return 0;
  let names: string[];
  try { names = await readdir(dir); } catch { return 0; }
  const queued = names.map((name) => QUEUED.exec(name)).filter((m) => m !== null).sort((a, b) => Number(a[1]) - Number(b[1]) || a[2]!.localeCompare(b[2]!));
  for (const [name, , sha] of queued) {
    const path = join(dir, name);
    let branch = "";
    try { const value = JSON.parse(await readFile(path, "utf8")) as { branch?: unknown }; if (typeof value.branch === "string") branch = value.branch; } catch { /* branch unknown */ }
    await rm(path, { force: true });
    await postCommitLocked(layout, sha!, branch || await currentBranch());
  }
  return queued.length;
}

async function postCommitLocked(layout: Layout, ref: string, branch: string): Promise<void> {
  const raw = await commitInfo(ref);
  if (!raw) return;

  // fieldbook's own store is not part of the change being recorded.
  // Without this, the commit that first adds the store swamps its own
  // entry with a file list of the bank.
  const info = withoutStore(raw, layout.storePath);
  if (!info.files.length) return;

  const cfg = await load(layout);
  const taskId = taskFromMessage(info.message);

  if (taskId) {
    const e = await entryMod.byId(layout, taskId);
    // Recording the same commit again (a rerun, a replayed queue) would
    // count its diff twice.
    if (e?.commits.some((sha) => sha.length >= 7 && info.sha.startsWith(sha))) return;
    if (e) {
      e.commits = [...new Set([...e.commits, info.sha])];
      e.files = [...new Set([...e.files, ...info.files])].slice(0, 60);
      e.diff_stat = { added: e.diff_stat.added + info.added, removed: e.diff_stat.removed + info.removed };
      if (!e.title) e.title = inline(safeCommitText(info.subject, cfg.redaction.enabled));
      if (!e.author) e.author = info.author;
      if (!e.branch) e.branch = branch;
      if (cfg.redaction.enabled) {
        const r = redact(e.body, { entropyWarning: false });
        if (r.hits.length) {
          const gitPath = await git("-C", layout.root, "rev-parse", "--git-path", "fieldbook-redactions");
          const backup = join(isAbsolute(gitPath) ? gitPath : join(layout.root, gitPath), `${Date.now()}-${e.id}.md`);
          await atomicWrite(backup, entryMod.serializeEntry(e));
          e.body = r.text;
          note(`redacted ${r.hits.join(", ")} from ${e.id}; original saved at ${backup}`);
        }
      }
      e.enriched = isEnriched(e.body);
      await entryMod.write(e);
      await maybeNag(layout, cfg.retention.hot_days, cfg.retention.prompt_every_days);
      return;
    }
  }

  // No entry was written. Record what can be proven and leave the why
  // blank rather than inventing it.
  await writeSkeleton(layout, info, branch, cfg.redaction.enabled);
  await maybeNag(layout, cfg.retention.hot_days, cfg.retention.prompt_every_days);
}

async function writeSkeleton(
  layout: Layout,
  info: NonNullable<Awaited<ReturnType<typeof commitInfo>>>,
  branch: string,
  redactOn: boolean,
): Promise<void> {
  const id = entryMod.newId();
  const base = entryMod.blank(id);
  const subject = inline(safeCommitText(info.subject, redactOn));
  const body = [
    "## What changed",
    "",
    subject,
    "",
    "## Why",
    "",
    "<!-- TODO:enrich -->",
    "_No reasoning was recorded when this commit was made. The next agent",
    "session can reconstruct it from the diff; if it does, this entry is",
    "marked `origin: inferred` so a reader knows nobody witnessed it._",
    "",
    "## Decisions",
    "",
    "<!-- TODO:enrich -->",
    "",
  ].join("\n");

  const e: entryMod.Entry = {
    ...base,
    path: join(layout.hot, entryMod.fileNameFor(id, info.date || new Date())),
    title: subject,
    branch,
    author: info.author,
    date: info.date || new Date().toISOString(),
    commits: [info.sha],
    files: info.files.slice(0, 60),
    diff_stat: { added: info.added, removed: info.removed },
    origin: "inferred",
    enriched: false,
    // Closed, so the next commit on the branch does not attach itself to a
    // skeleton nobody opened; each unrecorded commit gets its own.
    closed: true,
    body,
  };
  await entryMod.write(e);
  note(`no task entry for this commit; wrote skeleton ${id} (fieldbook pending)`);
}

/** Prune reminders are capped. A hook that nags on every commit is a
 *  hook people delete. */
type State = { lastNag?: string };
async function maybeNag(layout: Layout, hotDays: number, everyDays: number): Promise<void> {
  try {
    const f = Bun.file(layout.state);
    const state: State = (await f.exists()) ? ((await f.json()) as State) : {};
    const last = state.lastNag ? Date.parse(state.lastNag) : 0;
    if (Date.now() - last < everyDays * 864e5) return;

    const cutoff = Date.now() - hotDays * 864e5;
    const expiring = await entryMod.hotOlderThan(layout, cutoff);
    if (expiring.length) {
      const durable = expiring.filter((e) => e.durable).length;
      note(`${expiring.length} entries past ${hotDays} days${durable ? `, ${durable} flagged durable` : ""}. Run \`fieldbook prune\`.`);
    }
    await atomicWrite(layout.state, JSON.stringify({ ...state, lastNag: new Date().toISOString() }, null, 2));
  } catch { /* never fatal */ }
}

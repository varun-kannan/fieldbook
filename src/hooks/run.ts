/** The two hooks.
 *
 *  The agent writes reasoning before the commit exists. A post-commit
 *  hook has the commit but no reasoning. Neither writer holds both
 *  halves, so the work is split.
 *
 *  Nothing in this file is ever allowed to fail a commit. Every path
 *  returns quietly. A hook that blocks a commit is a hook that gets
 *  deleted, and a deleted hook records nothing at all. */
import { join } from "node:path";
import { storeLayout, findRoot, STORE, type Layout } from "../paths.ts";
import { load } from "../config.ts";
import * as entryMod from "../logs/entry.ts";
import { currentBranch, commitInfo } from "../util/sh.ts";
import { redact } from "../redact.ts";
import { isEnriched } from "../logs/digest.ts";
import { c } from "../util/term.ts";
import { atomicWrite, withLock } from "../util/fs.ts";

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

async function resolve(): Promise<{ layout: Layout } | null> {
  const root = await findRoot();
  if (!root) return null;
  let layout: Layout;
  try { layout = await storeLayout(root); } catch { return null; }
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

  const ctx = await resolve();
  if (!ctx) return;

  const f = Bun.file(msgFile);
  if (!(await f.exists())) return;
  const msg = await f.text();
  if (taskFromMessage(msg)) return;

  const branch = await currentBranch();
  const open = await entryMod.openTask(ctx.layout, branch);
  if (!open) return;

  const trimmed = msg.replace(/\s+$/, "");
  const sep = /\n\n[A-Za-z-]+:\s/.test(trimmed) || /\n[A-Za-z-]+:\s[^\n]*$/.test(trimmed) ? "\n" : "\n\n";
  await atomicWrite(msgFile, `${trimmed}${sep}${TRAILER}: ${open.id}\n`);
}

/** post-commit: attach the commit to its entry, or write a skeleton.
 *
 *  Redaction runs here, before anything reaches disk, never as cleanup
 *  afterwards. */
export async function postCommit(): Promise<void> {
  const ctx = await resolve();
  if (!ctx) return;
  await withLock(ctx.layout.store, () => postCommitLocked(ctx.layout));
}

async function postCommitLocked(layout: Layout): Promise<void> {

  const raw = await commitInfo("HEAD");
  if (!raw) return;

  // fieldbook's own store is not part of the change being recorded.
  // Without this, the commit that first adds the store swamps its own
  // entry with a file list of the bank.
  const info = withoutStore(raw, layout.storePath);
  if (!info.files.length) return;

  const cfg = await load(layout);
  const taskId = taskFromMessage(info.message);
  const branch = await currentBranch();

  if (taskId) {
    const e = await entryMod.byId(layout, taskId);
    if (e) {
      e.commits = [...new Set([...e.commits, info.sha.slice(0, 7)])];
      e.files = [...new Set([...e.files, ...info.files])].slice(0, 60);
      e.diff_stat = { added: e.diff_stat.added + info.added, removed: e.diff_stat.removed + info.removed };
      if (!e.title) e.title = safeCommitText(info.subject, cfg.redaction.enabled);
      if (!e.author) e.author = info.author;
      if (!e.branch) e.branch = branch;
      if (cfg.redaction.enabled) {
        const r = redact(e.body, { entropyWarning: false });
        e.body = r.text;
        if (r.hits.length) note(`redacted ${r.hits.join(", ")} from ${e.id}`);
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
  const body = [
    "## What changed",
    "",
    safeCommitText(info.subject, redactOn),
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
    title: safeCommitText(info.subject, redactOn),
    branch,
    author: info.author,
    date: info.date || new Date().toISOString(),
    commits: [info.sha.slice(0, 7)],
    files: info.files.slice(0, 60),
    diff_stat: { added: info.added, removed: info.removed },
    origin: "inferred",
    enriched: false,
    body,
  };
  await entryMod.write(e);
  note(`no task entry for this commit; wrote skeleton ${id} (fieldbook pending)`);
}

function note(msg: string) {
  // stderr, one line, never fatal.
  console.error(`${c.gray("fieldbook:")} ${msg}`);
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
    const expiring = (await entryMod.listHot(layout)).filter((e) => Date.parse(e.date || "") < cutoff);
    if (!expiring.length) return;

    const durable = expiring.filter((e) => e.durable).length;
    note(`${expiring.length} entries past ${hotDays} days${durable ? `, ${durable} flagged durable` : ""}. Run \`fieldbook prune\`.`);
    await atomicWrite(layout.state, JSON.stringify({ ...state, lastNag: new Date().toISOString() }, null, 2));
  } catch { /* never fatal */ }
}

/** Task entries.
 *
 *  One file per TASK, not per commit. Reasoning lives at the level of a
 *  branch or a pull request; commits are mechanical. Keying on a task id
 *  also means a squashed merge collapses ten commits without losing
 *  anything, and a rebase rewrites SHAs without orphaning an entry.
 *
 *  One file per task also means two people on parallel branches never
 *  touch the same file, so the log produces no merge conflicts. A shared
 *  append-only log would conflict on every merge. */
import { join } from "node:path";
import { readdir, mkdir } from "node:fs/promises";
import { relative } from "node:path";
import type { Layout } from "../paths.ts";
import * as fm from "../util/fm.ts";
import { atomicWrite } from "../util/fs.ts";
import { git, commitExists } from "../util/sh.ts";

export type Origin = "witnessed" | "inferred";

export type Entry = {
  path: string;
  id: string;
  title: string;
  branch: string;
  author: string;
  date: string;
  commits: string[];
  files: string[];
  diff_stat: { added: number; removed: number };
  tags: string[];
  origin: Origin;
  durable: boolean;
  enriched: boolean;
  closed: boolean;
  promoted_to: string;
  body: string;
  /** Frontmatter keys fieldbook does not use, kept verbatim on rewrite. */
  extra?: fm.Front;
  /** A `durable` value that is not a recognizable boolean, kept as written.
   *  Such an entry is never pruned: its owner meant something by it. */
  durableRaw?: unknown;
};

const KNOWN = new Set(["id", "title", "branch", "author", "date", "commits", "files", "diff_stat", "tags", "origin", "durable", "enriched", "closed", "promoted_to"]);

const ID_CHARS = "abcdefghijkmnpqrstuvwxyz23456789"; // no look-alikes

/** Random rather than sequential. A counter shared across branches
 *  collides, and a collision means two files with the same name, which
 *  is the merge conflict this layout exists to avoid. */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let s = "";
  for (const b of bytes) s += ID_CHARS[b % ID_CHARS.length];
  return `t-${s}`;
}

/** The file name for an entry. A commit date string keeps the calendar
 *  date in its own offset (a 01:45 +05:30 commit is filed under that day,
 *  not the UTC day before); a Date uses this machine's local date. */
export function fileNameFor(id: string, date: Date | string = new Date()): string {
  const own = typeof date === "string" ? /^(\d{4}-\d{2}-\d{2})T/.exec(date)?.[1] : undefined;
  const at = typeof date === "string" ? new Date(Number.isNaN(Date.parse(date)) ? Date.now() : Date.parse(date)) : date;
  const pad = (n: number) => String(n).padStart(2, "0");
  const d = own ?? `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return `${d}-${id}.md`;
}

export function blank(id = newId()): Omit<Entry, "path"> {
  return {
    id, title: "", branch: "", author: "", date: new Date().toISOString(),
    commits: [], files: [], diff_stat: { added: 0, removed: 0 }, tags: [],
    origin: "witnessed", durable: false, enriched: false, closed: false, promoted_to: "", body: "",
  };
}

export const TASK_ID = /^t-[a-z0-9]+$/;

export function toEntry(path: string, text: string): Entry | null {
  const { front, body } = fm.parse(text);
  const stat = (front.diff_stat ?? {}) as Record<string, unknown>;
  const origin = fm.str(front, "origin", "witnessed");
  const extra = Object.fromEntries(Object.entries(front).filter(([k]) => !KNOWN.has(k) && k !== "_malformed"));
  const durable = fm.boolValue(front.durable);
  const id = fm.str(front, "id");
  if (!TASK_ID.test(id)) return null;
  return {
    ...(Object.keys(extra).length ? { extra } : {}),
    ...(durable === null && front.durable !== undefined && front.durable !== null ? { durableRaw: front.durable } : {}),
    path,
    id,
    title: fm.str(front, "title"),
    branch: fm.str(front, "branch"),
    author: fm.str(front, "author"),
    date: fm.str(front, "date"),
    commits: fm.list(front, "commits"),
    files: fm.list(front, "files"),
    diff_stat: { added: Number(stat.added) || 0, removed: Number(stat.removed) || 0 },
    tags: fm.list(front, "tags"),
    origin: origin === "inferred" ? "inferred" : "witnessed",
    durable: durable ?? false,
    enriched: fm.bool(front, "enriched"),
    closed: fm.bool(front, "closed"),
    promoted_to: fm.str(front, "promoted_to"),
    body,
  };
}

export function serializeEntry(e: Omit<Entry, "path">): string {
  const front: fm.Front = {
    ...e.extra,
    id: e.id, title: e.title, branch: e.branch, author: e.author, date: e.date,
    commits: e.commits, files: e.files,
    diff_stat: { added: e.diff_stat.added, removed: e.diff_stat.removed },
    tags: e.tags, origin: e.origin, durable: e.durableRaw !== undefined && !e.durable ? e.durableRaw : e.durable, enriched: e.enriched,
  };
  if (e.closed) front.closed = true;
  if (e.promoted_to) front.promoted_to = e.promoted_to;
  return fm.compose(front, e.body);
}

/** Write an entry, unless the file already says exactly this: a rewrite
 *  that changes nothing still dirties the tree for every editor watching. */
export async function write(e: Entry): Promise<void> {
  const text = serializeEntry(e);
  try { if ((await Bun.file(e.path).text()) === text) return; } catch { /* new entry */ }
  await mkdir(join(e.path, ".."), { recursive: true });
  await atomicWrite(e.path, text);
}

export async function read(path: string): Promise<Entry | null> {
  const f = Bun.file(path);
  if (!(await f.exists()) || f.size > 1_000_000) return null;
  return toEntry(path, await f.text());
}

async function listDir(dir: string): Promise<string[]> {
  try {
    const names = await readdir(dir, { withFileTypes: true });
    return names.filter((n) => n.isFile() && n.name.endsWith(".md")).map((n) => n.name).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

export async function listHot(layout: Layout): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const p of await listDir(layout.hot)) {
    const e = await read(p);
    if (e?.id) out.push(e);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function newestHot(layout: Layout, limit: number): Promise<Entry[]> {
  const paths = (await listDir(layout.hot)).slice(-limit);
  const entries = await Promise.all(paths.map(read));
  return entries.filter((entry): entry is Entry => entry !== null);
}

/** Entries written by fieldbook are named after their id, so the file
 *  named for it is tried first: the post-commit hook calls this on every
 *  commit, and parsing thousands of hot logs there costs seconds. A
 *  hand-named file is still found by the full scan. */
export async function byId(layout: Layout, id: string): Promise<Entry | null> {
  const want = id.startsWith("t-") ? id : `t-${id}`;
  const paths = await listDir(layout.hot);
  for (const p of paths.filter((path) => path.endsWith(`-${want}.md`))) {
    const e = await read(p);
    if (e?.id === want) return e;
  }
  for (const e of await listHot(layout)) if (e.id === want) return e;
  return null;
}

/** Hot entries that may be older than `cutoff`. A name that starts with
 *  a date later than the cutoff (fieldbook names files by creation day)
 *  is skipped unparsed; any other name is read and judged by its date. */
export async function hotOlderThan(layout: Layout, cutoff: number): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const p of await listDir(layout.hot)) {
    const day = /^(\d{4}-\d{2}-\d{2})-/.exec(p.slice(layout.hot.length + 1))?.[1];
    if (day && Date.parse(`${day}T00:00:00Z`) - 864e5 > cutoff) continue;
    const e = await read(p);
    if (e && Date.parse(e.date || "") < cutoff) out.push(e);
  }
  return out;
}

/** The task a commit should attach itself to: the newest entry on this
 *  branch that has not been closed.
 *
 *  A task stays open across several commits, which is the whole point of
 *  making the task the unit of record. Closing "when the first commit
 *  lands" would silently split one piece of work into a real entry plus a
 *  string of orphan skeletons.
 *
 *  This is discovered rather than tracked in a pointer file, so it still
 *  works when an agent writes the entry by hand, which is the usual case. */
export async function openTask(layout: Layout, branch: string): Promise<Entry | null> {
  const future = Date.now() + 864e5;
  const open = (await newestHot(layout, 200)).filter((e) => !e.closed && (!Number.isFinite(Date.parse(e.date)) || Date.parse(e.date) <= future));
  const paths = open.map((entry) => relative(layout.root, entry.path));
  // Untracked or locally modified entries are this clone's own; a
  // committed entry came with the repository and may name any branch.
  // One ls-files call covers every open entry.
  const local = new Set(paths.length ? (await git("--literal-pathspecs", "-C", layout.root, "ls-files", "-z", "--others", "--modified", "--", ...paths)).split("\0").filter(Boolean) : []);
  const user = await git("-C", layout.root, "config", "user.name");
  const eligible = (entry: Entry) => local.has(relative(layout.root, entry.path)) || Boolean(user && entry.author === user);
  const mine = branch !== "HEAD" ? open.filter((e) => e.branch === branch && eligible(e)) : [];
  const unbranched = open.filter((e) => !e.branch && local.has(relative(layout.root, e.path)));
  const pool = mine.length ? mine : unbranched;
  return pool.sort((a, b) => a.date.localeCompare(b.date)).at(-1) ?? null;
}

/** Close every other open task on this branch. Starting a new task means
 *  the previous one is finished. */
export async function closeOthers(layout: Layout, branch: string, keepId: string): Promise<number> {
  let n = 0;
  for (const e of await listHot(layout)) {
    if (e.closed || e.id === keepId || e.branch !== branch) continue;
    e.closed = true;
    await write(e);
    n += 1;
  }
  return n;
}

export async function repairCorruptedShas(layout: Layout): Promise<number> {
  const candidates = (await git("-C", layout.root, "rev-list", "--all", "--abbrev=7", "--abbrev-commit")).split("\n").filter(Boolean);
  const yaml = (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML;
  const mapped = new Map(candidates.map((sha) => [String(yaml.parse(sha)), sha]));
  let repaired = 0;
  for (const entry of await listHot(layout)) {
    let changed = false;
    entry.commits = await Promise.all(entry.commits.map(async (value) => {
      if (/^[0-9a-f]{4,40}$/i.test(value) && await commitExists(value)) return value;
      const candidate = /^\d{8,}$/.test(value) ? mapped.get(value) : undefined;
      if (!candidate || !(await commitExists(candidate))) return value;
      changed = true;
      repaired += 1;
      return candidate;
    }));
    if (changed) await write(entry);
  }
  return repaired;
}

export const TEMPLATE = `## What changed

<!-- One paragraph. The diff already says which lines moved; say what it means. -->

## Why

<!-- The reason this change exists. This is the part git cannot hold and
     the part a reader in six months actually needs. -->

## Decisions

<!-- What you chose, and what you turned down and why. If there is a real
     decision here, set durable: true in the frontmatter above: that flag
     keeps the entry hot until someone chooses whether to promote it. -->

## Dead ends

<!-- What you tried that did not work. Optional, and often the most
     valuable section in the file. -->

## Notes for future changes

<!-- Landmines you left behind. Optional. -->
`;

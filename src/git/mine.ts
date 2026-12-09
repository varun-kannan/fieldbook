/** Git history mining.
 *
 *  Churn says where the work actually happens. Ownership says who to ask.
 *  Message patterns say what conventions the team already follows, so the
 *  bank describes the repo as it is rather than as a style guide wishes
 *  it were. All exact, all model-free. */
import { git, hasCommits } from "../util/sh.ts";
import { sep } from "node:path";
import { STORE } from "../paths.ts";

export type Mined = {
  commits: number;
  since: string;
  /** Author date of the newest commit mined, ISO 8601, or "" for none. */
  newest: string;
  churn: { path: string; commits: number }[];
  owners: { path: string; author: string; share: number }[];
  messageStyle: { conventional: boolean; prefixes: { prefix: string; count: number }[]; sampleSubjects: string[] };
  authors: { name: string; commits: number }[];
  firstCommit: string;
};

export const EMPTY: Mined = {
  commits: 0, since: "", newest: "", churn: [], owners: [],
  messageStyle: { conventional: false, prefixes: [], sampleSubjects: [] },
  authors: [], firstCommit: "",
};

function topDir(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return "(root)";
  if (["src", "lib", "app", "internal", "pkg", "packages", "services", "apps"].includes(parts[0] ?? "")) {
    return parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? "(root)");
  }
  return parts[0] ?? "(root)";
}

export async function mine(root: string, months = 12, store = STORE): Promise<Mined> {
  if (!(await hasCommits())) return EMPTY;

  const since = `${months} months ago`;
  const log = await git("-C", root, "log", `--since=${since}`, "--format=%x01%H%x02%an%x02%aI%x02%s", "--name-only");
  if (!log) return EMPTY;

  const churn = new Map<string, Set<string>>();
  const dirAuthors = new Map<string, Map<string, number>>();
  const authors = new Map<string, number>();
  const subjects: string[] = [];
  let commits = 0;
  let newest = "";

  for (const chunk of log.split("\x01")) {
    if (!chunk.trim()) continue;
    const nl = chunk.indexOf("\n");
    const header = nl === -1 ? chunk : chunk.slice(0, nl);
    const [sha = "", author = "", date = "", subject = ""] = header.split("\x02");
    if (!sha) continue;
    // git log lists newest first.
    if (!newest) newest = date;
    commits += 1;
    authors.set(author, (authors.get(author) ?? 0) + 1);
    if (subject) subjects.push(subject);

    const files = nl === -1 ? [] : chunk.slice(nl + 1).split("\n").map((f) => f.trim()).filter(Boolean);
    const touched = new Set<string>();
    for (const f of files) {
      if (f.startsWith(`${store}/`) || f.startsWith(`${STORE}/`)) continue;
      touched.add(topDir(f));
    }
    for (const dir of touched) {
      const set = churn.get(dir) ?? new Set<string>();
      set.add(sha);
      churn.set(dir, set);
      const byAuthor = dirAuthors.get(dir) ?? new Map<string, number>();
      byAuthor.set(author, (byAuthor.get(author) ?? 0) + 1);
      dirAuthors.set(dir, byAuthor);
    }
  }

  const churnList = [...churn.entries()]
    .map(([path, shas]) => ({ path, commits: shas.size }))
    .sort((a, b) => b.commits - a.commits).slice(0, 15);

  const owners = [...dirAuthors.entries()].map(([path, byAuthor]) => {
    const total = [...byAuthor.values()].reduce((a, b) => a + b, 0);
    const [author = "", n = 0] = [...byAuthor.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
    return { path, author, share: total ? Math.round((n / total) * 100) : 0 };
  }).sort((a, b) => b.share - a.share).slice(0, 15);

  const firstCommit = await git("-C", root, "log", "--reverse", "--format=%aI", "--max-count=1");

  return {
    commits,
    since,
    newest,
    churn: churnList,
    owners,
    messageStyle: styleOf(subjects),
    authors: [...authors.entries()].map(([name, c]) => ({ name, commits: c })).sort((a, b) => b.commits - a.commits).slice(0, 12),
    firstCommit,
  };
}

/** How long ago `iso` was, in the largest whole unit. */
export function relativeTime(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (!iso || Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "just now";
  const units: [string, number][] = [["year", 365 * 86400], ["month", 30 * 86400], ["day", 86400], ["hour", 3600], ["minute", 60]];
  const [unit, size] = units.find(([, size]) => seconds >= size)!;
  const n = Math.floor(seconds / size);
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]*\))?!?:\s/;

export function styleOf(subjects: string[]): Mined["messageStyle"] {
  const prefixes = new Map<string, number>();
  let conventional = 0;
  for (const s of subjects) {
    const m = CONVENTIONAL.exec(s);
    if (m) { conventional += 1; prefixes.set(m[1] ?? "", (prefixes.get(m[1] ?? "") ?? 0) + 1); continue; }
    const bracket = /^\[([A-Za-z0-9_-]+)\]/.exec(s) ?? /^([A-Z]+-\d+)[:\s]/.exec(s);
    if (bracket) prefixes.set(bracket[1] ?? "", (prefixes.get(bracket[1] ?? "") ?? 0) + 1);
  }
  return {
    conventional: subjects.length > 0 && conventional / subjects.length > 0.5,
    prefixes: [...prefixes.entries()].map(([prefix, count]) => ({ prefix, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    sampleSubjects: subjects.slice(0, 5),
  };
}

export { sep };

/** Thin wrappers over git. Every call is quiet and total: a failure
 *  returns an empty result rather than throwing, because nothing here is
 *  ever allowed to break a commit. */
import { $ } from "bun";
import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

$.throws(false);

export async function git(...args: string[]): Promise<string> {
  const r = await $`git ${args}`.quiet().nothrow();
  return r.exitCode === 0 ? r.stdout.toString().trim() : "";
}

export async function gitOk(...args: string[]): Promise<boolean> {
  const r = await $`git ${args}`.quiet().nothrow();
  return r.exitCode === 0;
}

export async function repoRoot(from?: string): Promise<string | null> {
  const cwd = from ?? process.cwd();
  const r = await $`git -C ${cwd} rev-parse --show-toplevel`.quiet().nothrow();
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

export async function currentBranch(): Promise<string> {
  return (await git("rev-parse", "--abbrev-ref", "HEAD")) || "HEAD";
}

export async function hasCommits(): Promise<boolean> {
  return gitOk("rev-parse", "--verify", "HEAD");
}

/** Whether a commit is here. In a partial clone a missing object would
 *  otherwise be fetched from the promisor remote: a network round-trip
 *  per entry, decided by ids in committed files. */
export async function commitExists(sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return false;
  const r = await $`git cat-file -e ${`${sha}^{commit}`}`.env({ ...process.env, GIT_NO_LAZY_FETCH: "1" }).quiet().nothrow();
  if (r.exitCode === 0) return true;
  if (sha.length === 40) return false;
  const candidates = (await git("rev-parse", `--disambiguate=${sha}`)).split("\n").filter(Boolean);
  for (const candidate of candidates) {
    const check = await $`git cat-file -e ${`${candidate}^{commit}`}`.env({ ...process.env, GIT_NO_LAZY_FETCH: "1" }).quiet().nothrow();
    if (check.exitCode === 0) return true;
  }
  return false;
}

/** Whether this clone may lack commits that exist elsewhere, so a commit
 *  id it cannot find proves nothing: a shallow clone, a partial clone
 *  (by config, or by the .promisor files git leaves beside its packs),
 *  or grafts that cut history short. */
export async function historyIncomplete(root: string): Promise<boolean> {
  if ((await git("-C", root, "rev-parse", "--is-shallow-repository")) === "true") return true;
  if (await git("-C", root, "config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$")) return true;
  const gitPath = async (name: string) => {
    const path = await git("-C", root, "rev-parse", "--git-path", name);
    return path && !isAbsolute(path) ? join(root, path) : path;
  };
  const packs = await gitPath("objects/pack");
  if (packs && (await readdir(packs).catch(() => [] as string[])).some((name) => name.endsWith(".promisor"))) return true;
  const grafts = await gitPath("info/grafts");
  return Boolean(grafts) && (await Bun.file(grafts).exists());
}

export type FileStat = { path: string; added: number; removed: number };
export type CommitInfo = {
  sha: string; subject: string; author: string; date: string;
  message: string;
  files: string[]; stats: FileStat[]; added: number; removed: number;
};

/** Everything the post-commit hook needs, in one `git show`.
 *
 *  This runs on every commit. Four separate git invocations cost more
 *  than the runtime start-up the whole Bun choice was made to avoid, so
 *  the header, the full message and the per-file stats come back
 *  together. */
export async function commitInfo(ref = "HEAD"): Promise<CommitInfo | null> {
  const clean = (value = "") => value.replace(/[\x1e\x1f]/g, "");
  const header = await $`git log -1 -z --format=%H%x00%s%x00%an%x00%aI%x00%B ${ref}`.quiet().nothrow();
  if (header.exitCode !== 0) return null;
  const [sha = "", subject = "", author = "", date = "", message = ""] = header.stdout.toString().split("\0").map(clean);
  if (!sha) return null;
  const diff = await $`git diff-tree --root --no-commit-id --numstat -r -z ${ref}`.quiet().nothrow();
  if (diff.exitCode !== 0) return null;

  let added = 0, removed = 0;
  const files: string[] = [];
  const stats: FileStat[] = [];
  for (const line of diff.stdout.toString().split("\0")) {
    if (!line.trim()) continue;
    const [a = "", r = "", ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (!path) continue;
    const av = a === "-" ? 0 : Number(a) || 0;
    const rv = r === "-" ? 0 : Number(r) || 0;
    files.push(path);
    stats.push({ path, added: av, removed: rv });
    added += av;
    removed += rv;
  }
  return { sha, subject, author, date, message, files, stats, added, removed };
}

export async function diffText(ref = "HEAD"): Promise<string> {
  return git("show", "--format=", "--unified=0", ref);
}

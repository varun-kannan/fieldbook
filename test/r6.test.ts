import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

$.throws(false);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const SLOW = 60_000;
let home = "";
const temps: string[] = [];

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("FIELDBOOK_") && !key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    FIELDBOOK_HOME: join(home, "fb"),
    NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
}

async function run(cwd: string, command: string, args: string[]) {
  const result = await $`${command} ${args}`.cwd(cwd).env(cleanEnv()).quiet().nothrow();
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
}

const git = (cwd: string, ...args: string[]) => run(cwd, "git", args);
const fb = (cwd: string, ...args: string[]) => run(cwd, "bun", ["run", CLI, ...args]);
const exists = async (path: string) => { try { await lstat(path); return true; } catch { return false; } };

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-r6-home-"));
  await Bun.write(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
});

afterAll(async () => {
  for (const dir of [...temps, home]) await rm(dir, { recursive: true, force: true }).catch(() => {});
}, SLOW);

describe("R6 separate git directory ownership", () => {
  test("init installs hooks when a separate git directory belongs to this work tree", async () => {
    const base = await temp("fieldbook-r6-separate-");
    const repo = join(base, "repo");
    const gitDir = join(base, "git-dir");
    await mkdir(repo);
    expect((await git(base, "init", "-q", "--separate-git-dir", gitDir, repo)).code).toBe(0);
    expect((await git(repo, "config", "--get", "core.worktree")).out.trim()).toBe("");
    await Bun.write(join(repo, "a.ts"), "export const a = 1\n");
    expect((await git(repo, "add", "a.ts")).code).toBe(0);
    expect((await git(repo, "commit", "-qm", "first")).code).toBe(0);

    const result = await fb(repo, "init", "--yes");
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("belongs to another work tree");
    expect(await exists(join(gitDir, "hooks", "prepare-commit-msg"))).toBe(true);
    expect(await exists(join(gitDir, "hooks", "post-commit"))).toBe(true);
  }, SLOW);

  test("init explains how to prove an unindexed separate git directory", async () => {
    const base = await temp("fieldbook-r6-unindexed-");
    const repo = join(base, "repo");
    const gitDir = join(base, "git-dir");
    await mkdir(repo);
    expect((await git(base, "init", "-q", "--separate-git-dir", gitDir, repo)).code).toBe(0);

    const result = await fb(repo, "init", "--yes");
    expect(result.code).toBe(0);
    expect(result.out).toContain("add and stage a file in this work tree, then retry");
    expect(await exists(join(gitDir, "hooks", "prepare-commit-msg"))).toBe(false);
    expect(await exists(join(gitDir, "hooks", "post-commit"))).toBe(false);
  }, SLOW);
});

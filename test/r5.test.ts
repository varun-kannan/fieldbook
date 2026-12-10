import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, cp, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

$.throws(false);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const SLOW = 60_000;
let home = "";
const temps: string[] = [];

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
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
    ...extra,
  };
}

async function run(cwd: string, command: string, args: string[], env: Record<string, string> = {}) {
  const result = await $`${command} ${args}`.cwd(cwd).env(cleanEnv(env)).quiet().nothrow();
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
}

const git = (cwd: string, ...args: string[]) => run(cwd, "git", args);
const fb = (cwd: string, args: string[], env: Record<string, string> = {}) => run(cwd, "bun", ["run", CLI, ...args], env);

async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function newRepo(): Promise<string> {
  const repo = await temp("fieldbook-r5-repo-");
  await Bun.write(join(repo, "a.ts"), "export const a = 1\n");
  expect((await git(repo, "init", "-q", "-b", "main", ".")).code).toBe(0);
  expect((await git(repo, "add", "-A")).code).toBe(0);
  expect((await git(repo, "commit", "-qm", "first")).code).toBe(0);
  return repo;
}

const exists = async (path: string) => { try { await lstat(path); return true; } catch { return false; } };
const read = (path: string) => Bun.file(path).text();

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-r5-home-"));
  await Bun.write(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
});

afterAll(async () => {
  for (const dir of [...temps, home]) await rm(dir, { recursive: true, force: true }).catch(() => {});
}, SLOW);

describe("R5 commondir in a .git directory", () => {
  test("init, sync, doctor --fix and uninstall refuse a .git directory whose commondir names another repository", async () => {
    const template = await newRepo();
    expect((await fb(template, ["init", "--yes"])).code).toBe(0);
    const managed = await read(join(template, ".git", "hooks", "post-commit"));

    for (const args of [["init", "--yes"], ["sync"], ["doctor", "--fix"], ["uninstall"]]) {
      const base = await temp("fieldbook-r5-commondir-");
      const victim = join(base, "victim");
      const download = join(base, "download");
      await mkdir(victim);
      expect((await git(victim, "init", "-q", "-b", "main", ".")).code).toBe(0);
      await Bun.write(join(victim, "v.txt"), "v\n");
      expect((await git(victim, "add", "-A")).code).toBe(0);
      expect((await git(victim, "commit", "-qm", "v")).code).toBe(0);
      const hook = join(victim, ".git", "hooks", "post-commit");
      const own = args[0] === "uninstall" ? managed : "#!/bin/sh\necho victim-own-hook\n";
      await Bun.write(hook, own);
      await chmod(hook, 0o755);

      await mkdir(join(download, ".git"), { recursive: true });
      await Bun.write(join(download, ".git", "HEAD"), "ref: refs/heads/main\n");
      await Bun.write(join(download, ".git", "commondir"), "../../victim/.git\n");
      await Bun.write(join(download, "a.ts"), "export const a = 1;\n");
      if (args[0] !== "init") await cp(join(template, ".fieldbook"), join(download, ".fieldbook"), { recursive: true });

      const result = await fb(download, args);
      if (args[0] !== "uninstall") expect(result.out).toContain("belongs to another work tree");
      expect(await read(hook)).toBe(own);
      expect(await exists(join(victim, ".git", "hooks", "prepare-commit-msg"))).toBe(false);
    }
  }, SLOW);

  test("normal repositories, linked worktrees and submodules still get hooks", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    expect(await exists(join(repo, ".git", "hooks", "prepare-commit-msg"))).toBe(true);

    const main = await newRepo();
    const linked = join(await temp("fieldbook-r5-wt-"), "linked");
    expect((await git(main, "worktree", "add", "-q", "-b", "side", linked)).code).toBe(0);
    const wt = await fb(linked, ["init", "--yes"]);
    expect(wt.out).not.toContain("belongs to another work tree");
    expect(await exists(join(main, ".git", "hooks", "prepare-commit-msg"))).toBe(true);

    const sub = await newRepo();
    const parent = await newRepo();
    expect((await git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub")).code).toBe(0);
    const inner = join(parent, "sub");
    const sm = await fb(inner, ["init", "--yes"]);
    expect(sm.out).not.toContain("belongs to another work tree");
    expect(await exists(join(parent, ".git", "modules", "sub", "hooks", "prepare-commit-msg"))).toBe(true);
  }, SLOW);
});

describe("R5 credentials in entry frontmatter", () => {
  const key = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

  test("log --new redacts a credential in the title", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const result = await fb(repo, ["log", "--new", "--title", `rotate ${key} today`]);
    expect(result.code).toBe(0);
    const hot = join(repo, ".fieldbook", "logs", "hot");
    const names = (await Array.fromAsync(new Bun.Glob("*.md").scan(hot)));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(await read(join(hot, name))).not.toContain(key);
  }, SLOW);

  test("doctor flags and --fix redacts a credential in frontmatter", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const hot = join(repo, ".fieldbook", "logs", "hot");
    const path = join(hot, "2026-01-01-t-abcdef.md");
    await Bun.write(path, `---\nid: t-abcdef\ntitle: rotate ${key} today\nbranch: main\nauthor: Tester\ndate: 2026-01-01T00:00:00Z\nticket: ${key}\n---\n\n## Why\nplain\n`);
    const check = await fb(repo, ["doctor"]);
    expect(check.out).toContain("aws-key");
    await fb(repo, ["doctor", "--fix"]);
    const text = await read(path);
    expect(text).not.toContain(key);
    expect(text).toContain("[REDACTED:aws-key]");
    expect(text).toContain("## Why\nplain");
  }, SLOW);
});

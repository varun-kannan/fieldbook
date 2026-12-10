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
  const repo = await temp("fieldbook-r4-repo-");
  await Bun.write(join(repo, "a.ts"), "export const a = 1\n");
  expect((await git(repo, "init", "-q", "-b", "main", ".")).code).toBe(0);
  expect((await git(repo, "add", "-A")).code).toBe(0);
  expect((await git(repo, "commit", "-qm", "first")).code).toBe(0);
  return repo;
}

const exists = async (path: string) => { try { await lstat(path); return true; } catch { return false; } };
const read = (path: string) => Bun.file(path).text();

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-r4-home-"));
  await Bun.write(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
});

afterAll(async () => {
  for (const dir of [...temps, home]) await rm(dir, { recursive: true, force: true }).catch(() => {});
}, SLOW);

describe("R4 foreign separate git directories", () => {
  test("init, sync, doctor --fix and uninstall refuse another work tree's separate git directory", async () => {
    const template = await newRepo();
    expect((await fb(template, ["init", "--yes"])).code).toBe(0);
    const managed = await read(join(template, ".git", "hooks", "post-commit"));

    for (const args of [["init", "--yes"], ["sync"], ["doctor", "--fix"], ["uninstall"]]) {
      const base = await temp("fieldbook-r4-separate-");
      const owner = join(base, "owner");
      const foreign = join(base, "foreign");
      const gitDir = join(base, "git-dir");
      await mkdir(owner);
      await mkdir(foreign);
      expect((await git(base, "init", "-q", "--separate-git-dir", gitDir, owner)).code).toBe(0);
      await Bun.write(join(foreign, ".git"), `gitdir: ${gitDir}\n`);
      await Bun.write(join(foreign, "a.ts"), "export const a = 1\n");
      await mkdir(join(gitDir, "hooks"), { recursive: true });
      await Bun.write(join(gitDir, "hooks", "post-commit"), managed);
      await chmod(join(gitDir, "hooks", "post-commit"), 0o755);
      if (args[0] !== "init") await cp(join(template, ".fieldbook"), join(foreign, ".fieldbook"), { recursive: true });

      const result = await fb(foreign, args);
      if (args[0] !== "uninstall") expect(result.out).toContain("belongs to another work tree");
      expect(await read(join(gitDir, "hooks", "post-commit"))).toBe(managed);
      expect(await exists(join(gitDir, "hooks", "prepare-commit-msg"))).toBe(false);
    }
  }, SLOW);
});

describe("R4 hook PATH handling", () => {
  test("a PATH fieldbook symlink that resolves inside the work tree is not run", async () => {
    const repo = await newRepo();
    const fbHome = join(await temp("fieldbook-r4-path-home-"), "fb");
    expect((await fb(repo, ["init", "--yes"], { FIELDBOOK_HOME: fbHome })).code).toBe(0);
    await rm(join(fbHome, "bin"), { recursive: true, force: true });

    const marker = join(repo, "PWNED");
    const target = join(repo, "tools", "fieldbook");
    const outside = join(await temp("fieldbook-r4-path-bin-"), "bin");
    await mkdir(join(repo, "tools"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await Bun.write(target, `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(target, 0o755);
    await symlink(target, join(outside, "fieldbook"));

    await Bun.write(join(repo, "b.ts"), "export const b = 1\n");
    expect((await git(repo, "add", "b.ts")).code).toBe(0);
    expect((await run(repo, "git", ["commit", "-qm", "second"], { FIELDBOOK_HOME: fbHome, PATH: `${outside}:${process.env.PATH}` })).code).toBe(0);
    expect(await exists(marker)).toBe(false);
  }, SLOW);
});

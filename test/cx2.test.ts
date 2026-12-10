import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureGroups } from "../src/bank/write.ts";
import type { Scan } from "../src/scan/index.ts";

Bun.$.throws(false);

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
    FIELDBOOK_HOME: join(home, "fieldbook"),
    NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
}

async function run(repo: string, args: string[]) {
  const result = await Bun.$`bun run ${CLI} ${args}`.cwd(repo).env(cleanEnv()).quiet().nothrow();
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

async function git(repo: string, ...args: string[]) {
  await Bun.$`git ${args}`.cwd(repo).env(cleanEnv()).quiet();
}

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fieldbook-cx2-"));
  temps.push(root);
  await git(root, "init", "-q", "-b", "main", ".");
  await Bun.write(join(root, "index.ts"), "export const value = 1;\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-qm", "initial");
  return root;
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-cx2-home-"));
  await Bun.write(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = test@example.com\n");
});

afterAll(async () => {
  for (const path of [...temps, home]) await rm(path, { recursive: true, force: true });
});

describe("hooks paths containing symlinks", () => {
  test("init and sync continue while doctor explains why hooks are not installed", async () => {
    const root = await repo();
    await mkdir(join(root, "actual-hooks"));
    await symlink("actual-hooks", join(root, "linked-hooks"));
    await git(root, "config", "core.hooksPath", "linked-hooks");

    const initialized = await run(root, ["init", "--yes"]);
    expect(initialized.code).toBe(0);
    expect(initialized.output).toContain("Hooks were not installed because the effective hooks path contains a symlink");

    const report = JSON.parse((await run(root, ["doctor", "--json"])).stdout);
    expect(report.hooks.hooks).toEqual(expect.arrayContaining([
      expect.objectContaining({ installed: false, reason: "effective hooks path contains a symlink" }),
    ]));

    const synced = await run(root, ["sync"]);
    expect(synced.code).toBe(0);
    expect(synced.output).toContain("Hooks were not installed because the effective hooks path contains a symlink");
  }, SLOW);
});

describe("feature file names", () => {
  test("keeps colliding normalized route groups in distinct stable files", () => {
    const routes = [
      { value: "GET /a.b/items", source: "one.ts" },
      { value: "GET /a-b/items", source: "two.ts" },
      { value: "GET /plain/items", source: "three.ts" },
    ];
    const scan = { details: { routes } } as unknown as Scan;

    const first = featureGroups(scan);
    const second = featureGroups(scan);
    expect(first).toEqual(second);
    expect(new Set(first.map((group) => group.file)).size).toBe(3);
    expect(first.find((group) => group.name === "plain")?.file).toBe("features/plain.md");
    expect(first.filter((group) => group.name !== "plain").every((group) => /^features\/a-b-[a-f0-9]+\.md$/.test(group.file))).toBe(true);
  });
});

describe("doctor text escaping", () => {
  test("escapes repository-derived values in plain-text findings", async () => {
    const root = await repo();
    expect((await run(root, ["init", "--yes"])).code).toBe(0);
    const hostile = "bad\n`name" + String.fromCodePoint(0x1b);
    const config = join(root, ".fieldbook", "config.yml");
    await Bun.write(config, `${await Bun.file(config).text()}  requested:\n    - ${JSON.stringify(hostile)}\n`);

    const result = await run(root, ["doctor"]);
    expect(result.output).toContain("unknown rules target bad 'name");
    expect(result.output).not.toContain("bad\n");
    expect(result.output).not.toContain("`name");
    expect(result.output).not.toContain(String.fromCodePoint(0x1b));
  }, SLOW);
});

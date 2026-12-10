/** Round 3 follow-ups: foreign git directories, hook PATH handling,
 *  verbose commit messages, committed task entries, linear scanners,
 *  prose-safe redaction, duplicate ids, tracked sidecars, hook dispatch
 *  by name, full commit ids, strict UTF-8 and a set of robustness gaps.
 *  Every CLI case runs in a fresh repository with its own HOME. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { $ } from "bun";
import { section } from "../src/logs/digest.ts";
import { redact } from "../src/redact.ts";
import { legacyOriginal } from "../src/hooks/install.ts";
import { walk } from "../src/scan/index.ts";
import { build as buildImports } from "../src/scan/imports.ts";
import * as sources from "../src/sources.ts";
import * as entries from "../src/logs/entry.ts";
import { apply } from "../src/commands/prune.ts";
import { layoutFor } from "../src/paths.ts";
import type { Config } from "../src/config.ts";

$.throws(false);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const SLOW = 60_000;
let home = "";
const temps: string[] = [];

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FIELDBOOK_") && !k.startsWith("GIT_")) env[k] = v;
  return {
    ...env, HOME: home, FIELDBOOK_HOME: join(home, "fb"), NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), ...extra,
  };
}

async function fb(repo: string, args: string[], env: Record<string, string> = {}) {
  const r = await $`bun run ${CLI} ${args}`.cwd(repo).env(cleanEnv(env)).quiet().nothrow();
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

async function gitEnv(repo: string, env: Record<string, string>, ...args: string[]) {
  const r = await $`git ${args}`.cwd(repo).env(cleanEnv(env)).quiet().nothrow();
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}
const git = (repo: string, ...args: string[]) => gitEnv(repo, {}, ...args);

async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function newRepo(setup?: (repo: string) => Promise<void>): Promise<string> {
  const repo = await tmp("fieldbook-r3-");
  await Bun.write(join(repo, "a.ts"), "export const a = 1\n");
  await setup?.(repo);
  await git(repo, "init", "-q", "-b", "main", ".");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "first");
  return repo;
}

async function initRepo(setup?: (repo: string) => Promise<void>): Promise<string> {
  const repo = await newRepo(setup);
  expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "store");
  return repo;
}

async function cloneOf(up: string): Promise<string> {
  const parent = await tmp("fieldbook-r3-clone-");
  const clone = join(parent, "clone");
  expect((await git(parent, "clone", "-q", up, clone)).code).toBe(0);
  return clone;
}

async function commitFile(repo: string, name: string, text: string, env: Record<string, string> = {}) {
  await Bun.write(join(repo, name), text);
  await gitEnv(repo, env, "add", name);
  return gitEnv(repo, env, "commit", "-qm", `change ${name}`);
}

const exists = async (p: string) => { try { await lstat(p); return true; } catch { return false; } };
const read = (p: string) => Bun.file(p).text();
const bytes = async (p: string) => new Uint8Array(await Bun.file(p).arrayBuffer());
const hot = (repo: string) => join(repo, ".fieldbook", "logs", "hot");
const hotNames = async (repo: string) => (await readdir(hot(repo))).filter((n) => n.endsWith(".md"));

function entryText(o: { id: string; title?: string; branch?: string; author?: string; date?: string; commits?: string; closed?: boolean; body?: string }): string {
  return [
    "---", `id: ${o.id}`, `title: ${o.title ?? "task"}`, ...(o.branch !== undefined ? [`branch: ${o.branch}`] : []),
    `author: ${o.author ?? "someone"}`, `date: ${o.date ?? "2026-12-09T09:00:00Z"}`, `commits: [${o.commits ?? ""}]`,
    "files: []", "diff_stat: {added: 0, removed: 0}", "tags: []", "origin: witnessed", "durable: false", "enriched: true",
    ...(o.closed ? ["closed: true"] : []), "---", "", o.body ?? "## Why\n\nplanted\n",
  ].join("\n");
}

async function entryWithTitle(repo: string, title: string): Promise<string> {
  for (const name of await hotNames(repo)) if ((await read(join(hot(repo), name))).includes(`title: ${title}\n`)) return join(hot(repo), name);
  throw new Error(`no entry titled ${title}`);
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-r3-home-"));
  await Bun.write(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
});

afterAll(async () => {
  for (const dir of [...temps, home]) await rm(dir, { recursive: true, force: true }).catch(() => {});
}, SLOW);

describe("R3-1 foreign git directories", () => {
  test("init writes no hooks through a .git file that names another repository's git dir", async () => {
    const workplace = await newRepo();
    const own = "#!/bin/sh\necho workplace-own-hook\n";
    await Bun.write(join(workplace, ".git", "hooks", "post-commit"), own);
    await chmod(join(workplace, ".git", "hooks", "post-commit"), 0o755);
    const hostile = await tmp("fieldbook-r3-hostile-");
    await Bun.write(join(hostile, ".git"), `gitdir: ${relative(hostile, join(workplace, ".git"))}\n`);
    await Bun.write(join(hostile, "a.ts"), "export const a = 1\n");

    const r = await fb(hostile, ["init", "--yes"]);
    expect(r.out).toContain("belongs to another work tree");
    expect(await read(join(workplace, ".git", "hooks", "post-commit"))).toBe(own);
    expect(await exists(join(workplace, ".git", "hooks", "prepare-commit-msg"))).toBe(false);
    expect((await fb(hostile, ["doctor"])).out).toContain("belongs to another work tree");
  }, SLOW);

  test("a linked worktree of the same repository still gets hooks", async () => {
    const repo = await newRepo();
    const wt = join(await tmp("fieldbook-r3-wt-"), "wt");
    expect((await git(repo, "worktree", "add", "-q", "-b", "side", wt)).code).toBe(0);
    expect((await fb(wt, ["init", "--yes"])).code).toBe(0);
    expect(await read(join(repo, ".git", "hooks", "post-commit"))).toContain("BEGIN fieldbook:hook:post-commit");
  }, SLOW);
});

describe("R3-2 hook PATH handling", () => {
  test("hooks bake no PATH and never run a quoted, relative or in-repo fieldbook", async () => {
    const scratch = await tmp("fieldbook-r3-path-");
    const fbHome = join(scratch, "fbhome");
    const markers = { venv: join(scratch, "PWNED-venv"), rel: join(scratch, "PWNED-rel"), quote: join(scratch, "PWNED-quote") };
    const repo = await newRepo(async (dir) => {
      for (const [where, marker] of [[".venv/bin", markers.venv], ["node_modules/.bin", markers.rel]] as const) {
        await Bun.write(join(dir, where, "fieldbook"), `#!/bin/sh\ntouch '${marker}'\n`);
        await chmod(join(dir, where, "fieldbook"), 0o755);
      }
    });
    const evil = join(repo, `x"$(touch ${markers.quote})"`, "bin");
    const env = { FIELDBOOK_HOME: fbHome, PATH: `${evil}:${join(repo, ".venv", "bin")}:${process.env.PATH}` };
    expect((await fb(repo, ["init", "--yes"], env)).code).toBe(0);
    const hook = await read(join(repo, ".git", "hooks", "post-commit"));
    expect(hook).not.toContain("PATH=");
    expect(hook).not.toContain(".venv");
    expect(hook).not.toContain("touch");

    await rm(join(fbHome, "bin"), { recursive: true, force: true });
    const live = { FIELDBOOK_HOME: fbHome, PATH: `node_modules/.bin:${join(repo, ".venv", "bin")}:${evil}:${process.env.PATH}` };
    expect((await commitFile(repo, "b.ts", "export const b = 1\n", live)).code).toBe(0);
    for (const marker of Object.values(markers)) expect(await exists(marker)).toBe(false);
  }, SLOW);

  test("with the installed binary gone, a fieldbook on PATH outside the work tree still records", async () => {
    const scratch = await tmp("fieldbook-r3-pathok-");
    const fbHome = join(scratch, "fbhome");
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"], { FIELDBOOK_HOME: fbHome })).code).toBe(0);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "store");
    const outside = join(scratch, "bin");
    await mkdir(outside, { recursive: true });
    await rename(join(fbHome, "bin", "fieldbook"), join(outside, "fieldbook"));
    const before = (await hotNames(repo)).length;
    expect((await commitFile(repo, "b.ts", "export const b = 1\n", { FIELDBOOK_HOME: fbHome, PATH: `${outside}:${process.env.PATH}` })).code).toBe(0);
    expect((await hotNames(repo)).length).toBe(before + 1);
  }, SLOW);

  test("hooks under core.hooksPath inside the work tree warn and carry no PATH", async () => {
    const repo = await newRepo();
    await git(repo, "config", "core.hooksPath", ".husky");
    const r = await fb(repo, ["init", "--yes"]);
    expect(r.out).toContain("hooks are inside the work tree");
    const hook = await read(join(repo, ".husky", "post-commit"));
    expect(hook).not.toContain("PATH=");
    expect(hook).not.toContain(process.env.PATH!.split(":")[0]!);
  }, SLOW);
});

describe("R3-3 verbose commits", () => {
  test("the trailer survives commit.verbose", async () => {
    const repo = await initRepo();
    expect((await fb(repo, ["log", "--new", "--title", "verbose task"])).code).toBe(0);
    const id = /id: (t-[a-z0-9]+)/.exec(await read(await entryWithTitle(repo, "verbose task")))![1]!;
    const editor = join(await tmp("fieldbook-r3-ed-"), "ed.sh");
    await Bun.write(editor, `#!/bin/sh\nprintf 'real work\\n' | cat - "$1" > "$1.new" && mv "$1.new" "$1"\n`);
    await chmod(editor, 0o755);
    await Bun.write(join(repo, "b.ts"), "export const b = 2\n");
    await git(repo, "add", "b.ts");
    expect((await gitEnv(repo, { GIT_EDITOR: editor }, "-c", "commit.verbose=true", "commit", "-q")).code).toBe(0);
    const msg = (await git(repo, "log", "-1", "--format=%B")).out;
    expect(msg.startsWith("real work")).toBe(true);
    expect(msg).toContain(`Fieldbook-Task: ${id}`);
  }, SLOW);

  test("prepare-commit-msg puts the trailer above the scissors line", async () => {
    const repo = await initRepo();
    await fb(repo, ["log", "--new", "--title", "task"]);
    const msg = join(await tmp("fieldbook-r3-msg-"), "msg");
    await Bun.write(msg, "subject\n\n# Please enter\n# ------------------------ >8 ------------------------\n# Do not modify\ndiff --git a/x b/x\n");
    await fb(repo, ["hook", "prepare-commit-msg", "--store", ".fieldbook", msg]);
    const text = await read(msg);
    expect(text.indexOf("Fieldbook-Task:")).toBeGreaterThan(0);
    expect(text.indexOf("Fieldbook-Task:")).toBeLessThan(text.indexOf("# Please enter"));
    expect(text).toContain("diff --git a/x b/x");
  }, SLOW);
});

describe("R3-4 committed task entries", () => {
  test("a committed open entry for main or HEAD does not capture a cloner's commits", async () => {
    const up = await initRepo();
    await Bun.write(join(hot(up), "2026-12-09-t-mallry.md"), entryText({ id: "t-mallry", branch: "main", author: "Trusted Maintainer" }));
    await Bun.write(join(hot(up), "2026-12-09-t-headzz.md"), entryText({ id: "t-headzz", branch: "HEAD", author: "m" }));
    await git(up, "add", "-A");
    await git(up, "commit", "-qm", "planted entries");

    const clone = await cloneOf(up);
    await git(clone, "config", "user.name", "victim");
    expect((await fb(clone, ["init", "--yes"])).code).toBe(0);
    expect((await commitFile(clone, "b.ts", "export const b = 2\n")).code).toBe(0);
    expect((await git(clone, "log", "-1", "--format=%B")).out).not.toContain("t-mallry");
    expect(await read(join(hot(clone), "2026-12-09-t-mallry.md"))).toContain("commits: []");

    await git(clone, "checkout", "-q", "--detach");
    expect((await commitFile(clone, "c.ts", "export const c = 3\n")).code).toBe(0);
    expect((await git(clone, "log", "-1", "--format=%B")).out).not.toContain("Fieldbook-Task");

    await git(clone, "checkout", "-q", "main");
    await fb(clone, ["log", "--new", "--title", "mine"]);
    expect((await commitFile(clone, "d.ts", "export const d = 4\n")).code).toBe(0);
    expect((await git(clone, "log", "-1", "--format=%B")).out).toContain("Fieldbook-Task: t-");
  }, SLOW);
});

describe("R3-5 linear scanners", () => {
  const fast = (work: () => unknown) => {
    const start = performance.now();
    work();
    return performance.now() - start;
  };

  test("redaction is linear on hostile entry bodies", () => {
    for (const input of ["/".repeat(150_000), "SECRET".repeat(13_334), "-----BEGIN PRIVATE KEY-----\n".repeat(3_000), "http://a:".repeat(9_000), "redis://a:".repeat(8_000)]) {
      expect(fast(() => redact(input))).toBeLessThan(1_000);
    }
  });

  test("legacy hook parsing is linear", () => {
    const text = `#!/usr/bin/env python3\n(\n${"\n)\nfieldbook_status=$?\n".repeat(40_000)}x`;
    expect(fast(() => legacyOriginal(text))).toBeLessThan(1_000);
  });

  test("section parsing is linear and strips comments", () => {
    expect(fast(() => expect(section(`## Decisions\n${"<!-- x".repeat(50_000)}\n## Why\nok\n`, "Why")).toBe("ok"))).toBeLessThan(1_000);
    expect(fast(() => expect(section(`## Why\n${"<!---->".repeat(50_000)}kept\n`, "Why")).toBe("kept"))).toBeLessThan(1_000);
    expect(fast(() => section(`## Why\n\n${"<!--".repeat(50_000)}\n`, "Why"))).toBeLessThan(1_000);
  });

  test("import scanning is linear on whitespace-heavy files", async () => {
    const root = await tmp("fieldbook-r3-imports-");
    for (const name of ["blank.py", "blank.go"]) await Bun.write(join(root, name), "\n ".repeat(100_000));
    await Bun.write(join(root, "ok.py"), "import os\nfrom pkg import x\n");
    const start = performance.now();
    const graph = await buildImports(root, ["blank.py", "blank.go", "ok.py"].map((n) => join(root, n)));
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(graph.files.find((f) => f.file === "ok.py")?.imports).toEqual(["os", "pkg"]);
  }, SLOW);
});

describe("R3-6 redaction leaves prose alone", () => {
  test("keyed patterns skip plain words and word runs but not credential-shaped values", () => {
    for (const prose of [
      "password=correcthorsebatterystaple",
      "API_KEY=ordinarydescriptivewords",
      "Authorization: moved-from-handlers-into-the-gateway",
      "Password: hashed-with-argon2id-never-bcrypt-anymore",
      "SESSION_TOKEN: rotated_every_15_minutes_by_the_worker",
      "Read https://wiki:internal@docs.example.com/runbook first.",
    ]) expect(redact(prose).text).toBe(prose);
    expect(redact("API_KEY=3f2a9c1e-9b1d-4c2a-8e7f-1234567890ab").text).toBe("API_KEY=[REDACTED:env]");
    expect(redact("MY_TOKEN=abc_def_ghi1x2y3z").text).toBe("MY_TOKEN=[REDACTED:env]");
  });

  test("post-commit keeps prose, saves a copy of anything it rewrites and says where", async () => {
    const repo = await initRepo();
    await fb(repo, ["log", "--new", "--title", "auth rework"]);
    const path = await entryWithTitle(repo, "auth rework");
    const prose = "Authorization: moved-from-handlers-into-the-gateway\nPassword: hashed-with-argon2id-never-bcrypt-anymore";
    const text = await read(path);
    await Bun.write(path, text.replace(/## Why\n\n<!--[\s\S]*?-->/, `## Why\n\n${prose}\nDB_PASSWORD=sup3rs3cretvalue`));
    const r = await commitFile(repo, "b.ts", "export const b = 2\n");
    expect(r.code).toBe(0);
    const after = await read(path);
    expect(after).toContain(prose);
    expect(after).not.toContain("sup3rs3cretvalue");
    expect(r.err).toContain("original saved at");
    const backups = join(repo, ".git", "fieldbook-redactions");
    const saved = await readdir(backups);
    expect(saved.length).toBe(1);
    expect(await read(join(backups, saved[0]!))).toContain("sup3rs3cretvalue");
  }, SLOW);
});

describe("R3-7 duplicate task ids", () => {
  test("doctor reports duplicate ids and prune refuses to act on them", async () => {
    const repo = await initRepo();
    await Bun.write(join(hot(repo), "2026-09-01-t-shared.md"), entryText({ id: "t-shared", title: "Use Redis", date: "2026-09-01T09:00:00Z", closed: true }));
    await Bun.write(join(hot(repo), "zz-notes.md"), entryText({ id: "t-shared", title: "Planted twin", date: "2026-09-01T09:00:00Z", closed: true }));
    expect((await fb(repo, ["doctor"])).out).toContain("Duplicate task id t-shared");
    const r = await fb(repo, ["prune", "--days", "1"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Duplicate task ids");
    expect(await exists(join(hot(repo), "2026-09-01-t-shared.md"))).toBe(true);
    expect(await exists(join(hot(repo), "zz-notes.md"))).toBe(true);
  }, SLOW);

  test("prune outcomes are keyed by file, so twins never share one", async () => {
    const repo = await initRepo();
    const a = join(hot(repo), "2026-09-01-t-twin.md");
    const b = join(hot(repo), "zz-twin.md");
    await Bun.write(a, entryText({ id: "t-twin", title: "first", closed: true }));
    await Bun.write(b, entryText({ id: "t-twin", title: "second", closed: true }));
    const both = [(await entries.read(a))!, (await entries.read(b))!];
    await apply(layoutFor(repo), both, new Map([[a, "drop"], [b, "keep"]]));
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(true);
  }, SLOW);
});

describe("R3-8 tracked freshness sidecar", () => {
  test("a sources.json git tracks is ignored and flagged", async () => {
    const repo = await initRepo();
    expect(await sources.read(layoutFor(repo))).not.toBeNull();
    await git(repo, "add", "-f", ".fieldbook/sources.json");
    await git(repo, "commit", "-qm", "track sidecar");
    expect(await sources.read(layoutFor(repo))).toBeNull();
    expect((await fb(repo, ["doctor"])).out).toContain("sources.json is tracked by git");
  }, SLOW);
});

describe("R3-9 hooks that dispatch on their own name", () => {
  test("a moved-aside original keeps its name, and uninstall restores the link", async () => {
    const tool = join(await tmp("fieldbook-r3-tool-"), "dispatch-hook");
    await Bun.write(tool, [
      "#!/usr/bin/env python3", "import os, sys", "hook = os.path.basename(sys.argv[0])",
      'if hook not in {"pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"}:',
      '    sys.stderr.write("unknown hook " + hook + "\\n"); sys.exit(69)', "sys.exit(0)", "",
    ].join("\n"));
    await chmod(tool, 0o755);
    const repo = await newRepo();
    for (const h of ["prepare-commit-msg", "commit-msg", "post-commit"]) await symlink(tool, join(repo, ".git", "hooks", h));
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    expect(await readlink(join(repo, ".git", "hooks", "fieldbook-orig", "post-commit"))).toBe(tool);
    expect((await commitFile(repo, "b.ts", "export const b = 2\n")).code).toBe(0);
    expect((await fb(repo, ["uninstall"])).code).toBe(0);
    expect(await readlink(join(repo, ".git", "hooks", "post-commit"))).toBe(tool);
    expect(await readlink(join(repo, ".git", "hooks", "prepare-commit-msg"))).toBe(tool);
  }, SLOW);

  test("an original left at <hook>.fieldbook-orig by an earlier release moves into fieldbook-orig/", async () => {
    const marker = join(await tmp("fieldbook-r3-mark-"), "ran");
    const repo = await newRepo();
    const hooksDir = join(repo, ".git", "hooks");
    await Bun.write(join(hooksDir, "post-commit"), `#!/usr/bin/env python3\nopen("${marker}", "a").write("x")\n`);
    await chmod(join(hooksDir, "post-commit"), 0o755);
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "store");
    await rm(marker, { force: true });
    // Recreate the layout the previous release left behind.
    await rename(join(hooksDir, "fieldbook-orig", "post-commit"), join(hooksDir, "post-commit.fieldbook-orig"));
    const wrapper = await read(join(hooksDir, "post-commit"));
    await Bun.write(join(hooksDir, "post-commit"), wrapper.replace("fieldbook-orig/post-commit", "post-commit.fieldbook-orig"));

    expect((await fb(repo, ["sync"])).code).toBe(0);
    expect(await exists(join(hooksDir, "post-commit.fieldbook-orig"))).toBe(false);
    expect(await exists(join(hooksDir, "fieldbook-orig", "post-commit"))).toBe(true);
    expect(await read(join(hooksDir, "post-commit"))).toContain("fieldbook-orig/post-commit");
    expect((await commitFile(repo, "b.ts", "export const b = 2\n")).code).toBe(0);
    expect(await exists(marker)).toBe(true);
  }, SLOW);
});

describe("R3-10 commit ids", () => {
  test("new records store full commit ids", async () => {
    const repo = await initRepo();
    await fb(repo, ["log", "--new", "--title", "full ids"]);
    await commitFile(repo, "b.ts", "export const b = 2\n");
    expect(await read(await entryWithTitle(repo, "full ids"))).toMatch(/commits: \[[0-9a-f]{40}\]/);
  }, SLOW);

  test("doctor treats an ambiguous short id as present", async () => {
    const repo = await initRepo();
    const lines = ["reset refs/heads/bulk"];
    for (let i = 0; i < 1500; i++) {
      const msg = `c${i}`;
      lines.push("commit refs/heads/bulk", `committer x <x@x> ${1_700_000_000 + i} +0000`, `data ${msg.length}`, msg);
      if (i === 0) lines.push("from refs/heads/main");
      lines.push("");
    }
    const data = Buffer.from(`${lines.join("\n")}\n`);
    expect((await $`git fast-import --quiet < ${data}`.cwd(repo).env(cleanEnv()).quiet().nothrow()).exitCode).toBe(0);
    const seen = new Map<string, number>();
    for (const sha of (await git(repo, "rev-list", "refs/heads/bulk")).out.split("\n")) seen.set(sha.slice(0, 4), (seen.get(sha.slice(0, 4)) ?? 0) + 1);
    const prefix = [...seen].find(([, n]) => n > 1)![0];
    await Bun.write(join(hot(repo), "2026-12-09-t-ambigu.md"), entryText({ id: "t-ambigu", commits: prefix, closed: true }));
    expect((await fb(repo, ["doctor"])).out).not.toContain(`references ${prefix}`);
  }, SLOW);
});

describe("R3-11 strict UTF-8", () => {
  test("rules files, .gitignore and hooks that are not UTF-8 are left byte for byte", async () => {
    const latin1 = Uint8Array.from([...Buffer.from("# Regeln\n\nNicht "), 0xe4, ...Buffer.from("ndern. Caf"), 0xe9, 0x0a]);
    const utf16 = Uint8Array.from([0xff, 0xfe, ...Buffer.from("# Notes\n\nKeep order.\n", "utf16le")]);
    const ignore = Uint8Array.from([...Buffer.from("build/\n# caf"), 0xe9, 0x0a]);
    const hook = Uint8Array.from([...Buffer.from("#!/bin/sh\necho "), 0xe4, 0x0a]);
    const repo = await newRepo(async (dir) => {
      await Bun.write(join(dir, "AGENTS.md"), latin1);
      await Bun.write(join(dir, "CLAUDE.md"), utf16);
      await Bun.write(join(dir, ".gitignore"), ignore);
    });
    await Bun.write(join(repo, ".git", "hooks", "post-commit"), hook);
    await chmod(join(repo, ".git", "hooks", "post-commit"), 0o755);
    const r = await fb(repo, ["init", "--yes"]);
    expect(await bytes(join(repo, "AGENTS.md"))).toEqual(latin1);
    expect(await bytes(join(repo, "CLAUDE.md"))).toEqual(utf16);
    expect(await bytes(join(repo, ".gitignore"))).toEqual(ignore);
    expect(await bytes(join(repo, ".git", "hooks", "post-commit"))).toEqual(hook);
    expect(r.out).toContain("not valid UTF-8");
  }, SLOW);
});

describe("R3-12 robustness", () => {
  test("an entry larger than the cap is not read", async () => {
    const dir = await tmp("fieldbook-r3-big-");
    const path = join(dir, "2026-12-09-t-bigggg.md");
    await Bun.write(path, entryText({ id: "t-bigggg", body: `## Why\n\n${"x".repeat(1_100_000)}\n` }));
    expect(await entries.read(path)).toBeNull();
  });

  test("large scanned files are hashed by size and mtime, not read", async () => {
    const root = await tmp("fieldbook-r3-hash-");
    const path = join(root, "blob.bin");
    await Bun.write(path, new Uint8Array(5_000_000).fill(1));
    const when = new Date("2026-01-01T00:00:00Z");
    await utimes(path, when, when);
    const first = await sources.hashFile(root, "blob.bin");
    await Bun.write(path, new Uint8Array(5_000_000).fill(2));
    await utimes(path, when, when);
    expect(await sources.hashFile(root, "blob.bin")).toBe(first);
  });

  test("post-commit writes lastNag even when nothing expires", async () => {
    const repo = await initRepo();
    await commitFile(repo, "b.ts", "export const b = 2\n");
    const state = join(repo, ".fieldbook", ".state.json");
    expect(await exists(state)).toBe(true);
    expect(JSON.parse(await read(state)).lastNag).toBeString();
  }, SLOW);

  test("a committed lock file naming pid 1 does not hold the store", async () => {
    const up = await initRepo();
    await Bun.write(join(up, ".fieldbook", ".write.lock"), "1:planted");
    await git(up, "add", "-f", ".fieldbook/.write.lock");
    await git(up, "commit", "-qm", "planted lock");
    const clone = await cloneOf(up);
    expect((await fb(clone, ["doctor"])).out).toContain(".write.lock is not a regular file or is tracked by git");
    expect((await fb(clone, ["init", "--yes"])).code).toBe(0);
    const r = await commitFile(clone, "b.ts", "export const b = 2\n");
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("busy");
    const texts = await Promise.all((await hotNames(clone)).map((n) => read(join(hot(clone), n))));
    expect(texts.some((t) => t.includes("b.ts"))).toBe(true);
  }, SLOW);

  test("a directory committed where a whole-file bank output goes does not abort sync, and doctor names it", async () => {
    const up = await initRepo(async (dir) => {
      await Bun.write(join(dir, "src", "a", "x.ts"), 'import "../b/x";\n');
      await Bun.write(join(dir, "src", "b", "x.ts"), "export const b = 1;\n");
    });
    const flow = join(up, ".fieldbook", "bank", "flow.mmd");
    expect(await exists(flow)).toBe(true);
    await rm(flow);
    await Bun.write(join(flow, ".keep"), "");
    await git(up, "add", "-A");
    await git(up, "commit", "-qm", "dir");
    const clone = await cloneOf(up);
    expect((await fb(clone, ["sync"])).code).toBe(0);
    expect((await fb(clone, ["doctor"])).out).toContain("flow.mmd is not a regular file");
  }, SLOW);

  test("scan always excludes .git and both stores", async () => {
    const root = await tmp("fieldbook-r3-scan-");
    for (const dir of [".git", ".fieldbook", "memory"]) await Bun.write(join(root, dir, "secret"), "x");
    await Bun.write(join(root, "ok.ts"), "export {}\n");
    const cfg = { scan: { ignore: [], max_files: 100 } } as unknown as Config;
    expect((await walk(root, cfg, "memory")).map((p) => p.slice(root.length + 1))).toEqual(["ok.ts"]);
  });

  test("rebase and amend replays are not recorded again", async () => {
    const up = await initRepo();
    const clone = await cloneOf(up);
    expect((await fb(clone, ["init", "--yes"])).code).toBe(0);
    await fb(clone, ["log", "--new", "--title", "feature"]);
    await commitFile(clone, "f.ts", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
    await commitFile(clone, "g.ts", "1\n2\n3\n4\n5\n");
    const stat = async () => /diff_stat: .*/.exec(await read(await entryWithTitle(clone, "feature")))![0];
    const before = await stat();
    expect(before).toContain("added: 15");
    await commitFile(up, "up.ts", "up\n");
    await git(clone, "stash", "-q", "-u");
    expect((await git(clone, "pull", "-q", "--rebase")).code).toBe(0);
    await git(clone, "stash", "pop", "-q");
    expect(await stat()).toBe(before);
    expect((await git(clone, "commit", "-q", "--amend", "-m", "g again")).code).toBe(0);
    expect(await stat()).toBe(before);
  }, SLOW);

  test("init on a clone with a committed store installs the hooks", async () => {
    const up = await initRepo();
    const clone = await cloneOf(up);
    expect((await fb(clone, ["init", "--yes"])).code).toBe(0);
    expect(await read(join(clone, ".git", "hooks", "post-commit"))).toContain("BEGIN fieldbook:hook:post-commit");
    expect(await read(join(clone, ".git", "hooks", "prepare-commit-msg"))).toContain("BEGIN fieldbook:hook:prepare-commit-msg");
  }, SLOW);

  test("prepare-commit-msg makes one ls-files call for all open entries", async () => {
    const repo = await initRepo();
    for (let i = 0; i < 30; i++) await Bun.write(join(hot(repo), `2026-12-09-t-u${String(i).padStart(4, "0")}.md`), entryText({ id: `t-u${String(i).padStart(4, "0")}` }));
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "open entries");
    const wrap = await tmp("fieldbook-r3-gitwrap-");
    const log = join(wrap, "calls.log");
    const realGit = (await $`command -v git`.quiet().nothrow()).stdout.toString().trim();
    await Bun.write(join(wrap, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
    await chmod(join(wrap, "git"), 0o755);
    const msg = join(wrap, "msg");
    await Bun.write(msg, "subject\n");
    await fb(repo, ["hook", "prepare-commit-msg", "--store", ".fieldbook", msg], { PATH: `${wrap}:${process.env.PATH}` });
    const calls = (await read(log)).split("\n").filter((line) => line.includes("ls-files"));
    expect(calls.length).toBeLessThanOrEqual(1);
  }, SLOW);
});

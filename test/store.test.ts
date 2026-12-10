/** The store location, migration, rules targets, doctor --json and the
 *  freshness sidecar: the interface other tools drive fieldbook through.
 *  Every repository here is a fresh temporary one with real git. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, readdir, symlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { validateStore, requestedStore, layoutFor, flagValue, stripGlobalFlags } from "../src/paths.ts";
import { parseTargets, parseRulesMode } from "../src/rules/inject.ts";
import { isAgentContext, run as runScan } from "../src/scan/index.ts";
import * as blocks from "../src/util/blocks.ts";
import { rewriteStorePath, rewriteGeneratedBlocks, updateReferences } from "../src/store.ts";
import { install as installHooks } from "../src/hooks/install.ts";
import { stale, sectionSources, build as buildSidecar, type Sidecar } from "../src/sources.ts";
import { DEFAULTS } from "../src/config.ts";

$.throws(false);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const STORE_TS = join(import.meta.dir, "..", "src", "store.ts");
const PATHS_TS = join(import.meta.dir, "..", "src", "paths.ts");
const NEW = ".harness/memory";
let home = "";
const temps: string[] = [];

/** The environment with fieldbook's own variables removed, so a value in
 *  the shell running the tests cannot leak into a case. */
function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FIELDBOOK_")) env[k] = v;
  return { ...env, FIELDBOOK_HOME: home, NO_COLOR: "1", ...extra };
}

async function fb(repo: string, args: string[], env: Record<string, string> = {}) {
  const r = await $`bun run ${CLI} ${args}`.cwd(repo).env(cleanEnv(env)).quiet().nothrow();
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), stdout: r.stdout.toString() };
}

async function git(repo: string, ...args: string[]) {
  const r = await $`git ${args}`.cwd(repo).env(cleanEnv()).quiet().nothrow();
  return r.stdout.toString().trim();
}

async function newRepo(setup?: (repo: string) => Promise<void>): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "fieldbook-store-"));
  temps.push(repo);
  await mkdir(join(repo, "src"), { recursive: true });
  await Bun.write(join(repo, "package.json"), JSON.stringify({ name: "demo", type: "module", dependencies: { express: "^4.19.0" } }));
  await Bun.write(join(repo, "src", "index.js"), "import './store.js'\nexport const port = process.env.PORT\n");
  await Bun.write(join(repo, "src", "store.js"), "export const store = new Map()\n");
  await setup?.(repo);
  await git(repo, "init", "-q", ".");
  await git(repo, "config", "user.email", "t@example.com");
  await git(repo, "config", "user.name", "Tester");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "feat: first");
  return repo;
}

const exists = async (p: string) => { try { await stat(p); return true; } catch { return false; } };
const read = (p: string) => Bun.file(p).text();

/** Every file under a directory, relative, sorted. */
async function tree(dir: string): Promise<string[]> {
  return (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: dir, dot: true }))).sort();
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fieldbook-store-home-"));
});

afterAll(async () => {
  for (const dir of [...temps, home]) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe("store path validation", () => {
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "fieldbook-validate-"));
    temps.push(root);
    const outside = await mkdtemp(join(tmpdir(), "fieldbook-outside-"));
    temps.push(outside);
    await symlink(outside, join(root, "linked"));
    await Bun.write(join(root, "afile"), "x");
  });

  test("accepts a nested relative path and normalizes it", async () => {
    expect(await validateStore(root, "./.harness/memory/")).toBe(".harness/memory");
    expect(await validateStore(root, ".harness\\memory")).toBe(".harness/memory");
  });

  test("rejects absolute paths, parent segments and the repository root", async () => {
    await expect(validateStore(root, "/tmp/store")).rejects.toThrow("relative");
    await expect(validateStore(root, "C:\\store")).rejects.toThrow("relative");
    await expect(validateStore(root, "../store")).rejects.toThrow("..");
    await expect(validateStore(root, "a/../../store")).rejects.toThrow("..");
    await expect(validateStore(root, ".")).rejects.toThrow("subdirectory");
    await expect(validateStore(root, ".git/fieldbook")).rejects.toThrow(".git");
  });

  test("rejects characters that would need quoting in a hook", async () => {
    await expect(validateStore(root, "my store")).rejects.toThrow("letters");
    await expect(validateStore(root, 'x"; rm -rf ~; "')).rejects.toThrow("letters");
    await expect(validateStore(root, "$(id)")).rejects.toThrow("letters");
  });

  test("rejects a path through a symlink or a file", async () => {
    await expect(validateStore(root, "linked/memory")).rejects.toThrow("symlink");
    await expect(validateStore(root, "linked")).rejects.toThrow("symlink");
    await expect(validateStore(root, "afile/memory")).rejects.toThrow("not a directory");
  });

  test("the --store flag wins over FIELDBOOK_STORE", () => {
    const prev = process.env.FIELDBOOK_STORE;
    process.env.FIELDBOOK_STORE = ".from-env";
    try {
      expect(requestedStore(["--store", ".from-flag"])).toBe(".from-flag");
      expect(requestedStore(["--store=.eq-flag"])).toBe(".eq-flag");
      expect(requestedStore([])).toBe(".from-env");
    } finally {
      if (prev === undefined) delete process.env.FIELDBOOK_STORE; else process.env.FIELDBOOK_STORE = prev;
    }
  });

  test("references to the binary home are not mistaken for the store", () => {
    const text = "see `.fieldbook/bank/x.md` and @.fieldbook/logs/ but not ~/.fieldbook/bin or $HOME/.fieldbook/bin";
    expect(rewriteStorePath(text, ".fieldbook", NEW)).toBe(
      "see `.harness/memory/bank/x.md` and @.harness/memory/logs/ but not ~/.fieldbook/bin or $HOME/.fieldbook/bin",
    );
  });
});

describe("a store at .harness/memory", () => {
  let repo = "";
  const env = { FIELDBOOK_STORE: NEW };
  beforeAll(async () => { repo = await newRepo(); });

  test("init writes the store there and nothing at .fieldbook", async () => {
    const { code, out } = await fb(repo, ["init", "--yes"], env);
    expect(code).toBe(0);
    expect(out).toContain("bank files written");
    expect(await exists(join(repo, NEW, "config.yml"))).toBe(true);
    expect(await exists(join(repo, NEW, "bank", "memory-index.md"))).toBe(true);
    expect(await exists(join(repo, NEW, "sources.json"))).toBe(true);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
  });

  test("the rules block names the store and points at memory-index.md", async () => {
    const agents = await read(join(repo, "AGENTS.md"));
    expect(agents).toContain(`@${NEW}/bank/00-overview.md`);
    expect(agents).toContain(`${NEW}/bank/memory-index.md`);
    expect(agents).toContain(`fieldbook log --new --store ${NEW}`);
    expect(agents).not.toContain(".fieldbook/");
    expect(await read(join(repo, NEW, "bank", "00-overview.md"))).toContain(`${NEW}/logs/hot/`);
  });

  test("gitignore covers the derived files at the new location", async () => {
    const gi = (await read(join(repo, ".gitignore"))).split("\n");
    for (const f of ["index.json", ".state.json", "sources.json"]) expect(gi).toContain(`${NEW}/${f}`);
  });

  test("the installed hooks remember the store", async () => {
    for (const hook of ["post-commit", "prepare-commit-msg"]) {
      expect(await read(join(repo, ".git", "hooks", hook))).toContain(`--store "${NEW}"`);
    }
  });

  test("a commit made after the env var is gone still lands in the store", async () => {
    await git(repo, "add", "-A");
    await Bun.write(join(repo, "src", "extra.js"), "export const extra = 1\n");
    await git(repo, "add", "-A");
    // git() runs with every FIELDBOOK_ variable stripped, FIELDBOOK_STORE included.
    await git(repo, "commit", "-qm", "feat: extra");
    const hot = (await readdir(join(repo, NEW, "logs", "hot"))).filter((f) => f.endsWith(".md"));
    expect(hot.length).toBe(1);
    const entry = await read(join(repo, NEW, "logs", "hot", hot[0]!));
    expect(entry).toContain("src/extra.js");
    expect(entry).not.toContain(`${NEW}/bank`);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
  });

  test("every command resolves the store from the environment", async () => {
    expect((await fb(repo, ["log", "--new", "--title", "store test", "--print"], env)).code).toBe(0);
    const pending = await fb(repo, ["pending", "--json"], env);
    expect(pending.code).toBe(0);
    expect(pending.stdout).toContain(`${NEW}/`);
    const search = await fb(repo, ["search", "express", "--json"], env);
    expect(search.code).toBe(0);
    expect(JSON.parse(search.stdout).length).toBeGreaterThan(0);
    expect((await fb(repo, ["prune", "--dry-run"], env)).code).toBe(0);
    const promote = await fb(repo, ["promote", "t-nosuch"], env);
    expect(promote.out).toContain(`${NEW}/logs/hot/`);
    expect(JSON.parse((await fb(repo, ["doctor", "--json"], env)).stdout).summary.errors).toBe(0);
    expect((await fb(repo, ["sync"], env)).code).toBe(0);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
  }, 60_000);

  test("the --store flag works without the env var and wins over it", async () => {
    const r = await fb(repo, ["pending", "--json", "--store", NEW], { FIELDBOOK_STORE: ".elsewhere" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${NEW}/`);
    expect(await exists(join(repo, ".elsewhere"))).toBe(false);
  });

  test("an invalid store is refused before anything is written", async () => {
    const r = await fb(repo, ["sync", "--store", "../outside"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("..");
  });
});

describe("a symlinked store path", () => {
  test("init refuses it and writes nothing through the link", async () => {
    const outside = await mkdtemp(join(tmpdir(), "fieldbook-link-target-"));
    temps.push(outside);
    const repo = await newRepo(async (r) => { await symlink(outside, join(r, "linked")); });
    const { code, out } = await fb(repo, ["init", "--yes", "--store", "linked/memory"]);
    expect(code).toBe(1);
    expect(out).toContain("symlink");
    expect(await readdir(outside)).toEqual([]);
    expect(await exists(join(repo, "AGENTS.md"))).toBe(false);
  });
});

describe("moving a .fieldbook store", () => {
  let repo = "";
  beforeAll(async () => {
    repo = await newRepo(async (r) => { await mkdir(join(r, ".claude"), { recursive: true }); });
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const gotchas = join(repo, ".fieldbook", "bank", "06-gotchas.md");
    await Bun.write(gotchas, `${await read(gotchas)}\nHuman note: see .fieldbook/bank/04-decisions.md first.\n`);
    const agents = join(repo, "AGENTS.md");
    await Bun.write(agents, (await read(agents)).replace("Instructions for any AI agent", "Our own words about .fieldbook/ stay. Instructions for any AI agent"));
    await fb(repo, ["log", "--new", "--title", "before the move"]);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "chore: add fieldbook");
  }, 60_000);

  test("sync with a new store moves everything and says so in one line", async () => {
    const before = await tree(join(repo, ".fieldbook"));
    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(0);
    const lines = out.split("\n").filter((l) => l.startsWith("Moved store"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(`.fieldbook/ to ${NEW}/`);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
    const after = await tree(join(repo, NEW));
    for (const f of before.filter((p) => !p.startsWith(".write.lock"))) expect(after).toContain(f);
    expect(after.some((f) => f.startsWith("logs/hot/") && f.endsWith(".md"))).toBe(true);
  }, 60_000);

  test("hand-written bank line surviving migration is left exactly as written", async () => {
    const gotchas = await read(join(repo, NEW, "bank", "06-gotchas.md"));
    expect(gotchas).toContain("Human note: see .fieldbook/bank/04-decisions.md first.");
    expect(await read(join(repo, NEW, "bank", "00-overview.md"))).toContain(`${NEW}/logs/hot/`);
  });

  test("rules blocks are rewritten; text outside them is left alone", async () => {
    const agents = await read(join(repo, "AGENTS.md"));
    expect(agents).toContain("Our own words about .fieldbook/ stay.");
    const block = agents.slice(agents.indexOf("BEGIN fieldbook:rules"));
    expect(block).toContain(`@${NEW}/bank/00-overview.md`);
    expect(block).not.toContain(".fieldbook/");
    const claude = await read(join(repo, "CLAUDE.md"));
    expect(claude).toContain(`@${NEW}/bank/00-overview.md`);
    expect(claude).not.toContain(".fieldbook/");
  });

  test("hooks and gitignore point at the new store", async () => {
    expect(await read(join(repo, ".git", "hooks", "post-commit"))).toContain(`--store "${NEW}"`);
    const gi = await read(join(repo, ".gitignore"));
    expect(gi).toContain(`${NEW}/index.json`);
    expect(gi).not.toContain(".fieldbook/index.json");
  });

  test("doctor --json reports the moved store as healthy", async () => {
    const r = await fb(repo, ["doctor", "--json"], { FIELDBOOK_STORE: NEW });
    const report = JSON.parse(r.stdout);
    expect(report.store).toBe(NEW);
    expect(report.hooks.hooks.every((h: { current: boolean }) => h.current)).toBe(true);
    expect(report.summary.errors).toBe(0);
  }, 60_000);
});

describe("two stores at once", () => {
  test("are never merged: sync stops and changes nothing", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await mkdir(join(repo, NEW), { recursive: true });
    await Bun.write(join(repo, NEW, "config.yml"), "version: 1\n");
    const oldTree = await tree(join(repo, ".fieldbook"));
    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(1);
    expect(out).toContain("both");
    expect(out).toContain("Refusing to merge");
    expect(await tree(join(repo, ".fieldbook"))).toEqual(oldTree);
    expect(await tree(join(repo, NEW))).toEqual(["config.yml"]);
  }, 60_000);

  test("an empty target folder is not a store and does not block the move", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await mkdir(join(repo, NEW), { recursive: true });
    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(0);
    expect(out).toContain("Moved store");
    expect(await exists(join(repo, NEW, "config.yml"))).toBe(true);
  }, 60_000);
});

describe("a move interrupted midway", () => {
  /** Run the migration in a child process and SIGKILL it at one point. */
  async function killDuring(repo: string, at: "copy" | "rename") {
    const script = `
      import { migrateStore } from ${JSON.stringify(STORE_TS)};
      import { layoutFor } from ${JSON.stringify(PATHS_TS)};
      const root = process.env.FB_ROOT;
      const die = (point) => () => { if (process.env.FB_KILL === point) process.kill(process.pid, "SIGKILL"); };
      await migrateStore(root, layoutFor(root, ${JSON.stringify(NEW)}), { afterCopy: die("copy"), afterRename: die("rename") });
    `;
    const r = await $`bun -e ${script}`.cwd(repo).env(cleanEnv({ FB_ROOT: repo, FB_KILL: at })).quiet().nothrow();
    expect(r.exitCode).not.toBe(0);
  }

  test("killed after the copy: the original is intact and the rerun completes", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const original = await tree(join(repo, ".fieldbook"));
    await killDuring(repo, "copy");
    expect(await tree(join(repo, ".fieldbook"))).toEqual(original);
    expect(await exists(join(repo, NEW))).toBe(false);

    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(0);
    expect(out).toContain("Moved store");
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
    for (const f of original) expect(await exists(join(repo, NEW, f))).toBe(true);
    // The staging copy from the killed run is cleaned up.
    expect((await readdir(join(repo, ".harness"))).filter((n) => n.includes("migrate"))).toEqual([]);
  }, 60_000);

  test("killed after the rename: the rerun finishes the move", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const original = await tree(join(repo, ".fieldbook"));
    await killDuring(repo, "rename");
    expect(await exists(join(repo, ".fieldbook"))).toBe(true);
    expect(await exists(join(repo, NEW, ".migrating.json"))).toBe(true);

    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(0);
    expect(out).toContain("Moved store");
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
    expect(await exists(join(repo, NEW, ".migrating.json"))).toBe(false);
    for (const f of original) expect(await exists(join(repo, NEW, f))).toBe(true);
    expect(await read(join(repo, "AGENTS.md"))).toContain(`@${NEW}/bank/00-overview.md`);
  }, 60_000);

  test("a write to the old store after the copy is never deleted", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await killDuring(repo, "rename");
    await Bun.write(join(repo, ".fieldbook", "logs", "hot", "2026-12-09-t-late01.md"), "---\nid: t-late01\n---\nwritten after the copy\n");
    const { code, out } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(1);
    expect(out).toContain("Refusing to delete");
    expect(await read(join(repo, ".fieldbook", "logs", "hot", "2026-12-09-t-late01.md"))).toContain("written after the copy");
  }, 60_000);
});

describe("rules targets", () => {
  let repo = "";
  const gemini = "# Gemini notes\n\nHand-written, no fieldbook block.\n";
  beforeAll(async () => {
    repo = await newRepo(async (r) => {
      await mkdir(join(r, ".cursor"), { recursive: true });
      await Bun.write(join(r, "GEMINI.md"), gemini);
    });
  });

  test("names are validated against the files fieldbook writes", () => {
    expect(parseTargets(" Agents, claude ,copilot")).toEqual(["agents", "claude", "copilot"]);
    expect(() => parseTargets("agents,vscode")).toThrow("vscode");
    expect(() => parseTargets(",")).toThrow("empty");
  });

  test("a list writes only those targets and never the detected ones", async () => {
    const { code } = await fb(repo, ["init", "--yes"], { FIELDBOOK_TARGETS: "claude" });
    expect(code).toBe(0);
    const claude = await read(join(repo, "CLAUDE.md"));
    // With AGENTS.md left out, the target carries the full rules itself.
    expect(claude).toContain("@.fieldbook/bank/00-overview.md");
    expect(claude).toContain(".fieldbook/bank/memory-index.md");
    expect(claude).toContain("**Before changing anything:**");
    expect(await exists(join(repo, "AGENTS.md"))).toBe(false);
    expect(await exists(join(repo, ".cursor", "rules", "fieldbook.mdc"))).toBe(false);
    expect(await read(join(repo, "GEMINI.md"))).toBe(gemini);
  });

  test("doctor --fix does not create a file outside the list", async () => {
    await fb(repo, ["doctor", "--fix"]);
    expect(await exists(join(repo, "AGENTS.md"))).toBe(false);
  });

  test("a new list adds targets without deleting earlier ones", async () => {
    const { code } = await fb(repo, ["sync", "--targets", "agents,gemini"]);
    expect(code).toBe(0);
    expect(await exists(join(repo, "AGENTS.md"))).toBe(true);
    const gem = await read(join(repo, "GEMINI.md"));
    expect(gem).toContain("Hand-written, no fieldbook block.");
    expect(gem).toContain("BEGIN fieldbook:rules");
    expect(await exists(join(repo, "CLAUDE.md"))).toBe(true);
  });

  test("the list is remembered when a later run passes none", async () => {
    await rm(join(repo, "AGENTS.md"));
    expect((await fb(repo, ["sync"])).code).toBe(0);
    expect(await exists(join(repo, "AGENTS.md"))).toBe(true);
    expect(await exists(join(repo, ".cursor", "rules", "fieldbook.mdc"))).toBe(false);
  });

  test("an unknown name is an error", async () => {
    const r = await fb(repo, ["sync", "--targets", "agents,notatool"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("notatool");
  });
});

describe("doctor --json and freshness", () => {
  let repo = "";
  const env = { FIELDBOOK_STORE: NEW };
  const doctorJson = async () => JSON.parse((await fb(repo, ["doctor", "--json"], env)).stdout);
  const staleNames = async () => ((await doctorJson()).stale as { section: string }[]).map((x) => x.section);
  const bankFile = (name: string) => join(repo, NEW, "bank", name);

  beforeAll(async () => {
    repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"], env)).code).toBe(0);
  }, 60_000);

  test("before init it reports an uninitialized store as JSON", async () => {
    const fresh = await newRepo();
    const r = await fb(fresh, ["doctor", "--json"], env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ initialized: false, store: NEW });
  });

  test("reports the store, bank token estimates, unfilled sections and hooks", async () => {
    const report = await doctorJson();
    expect(report).toMatchObject({ schema: 1, initialized: true, store: NEW, memory_index: `${NEW}/bank/memory-index.md` });
    const overview = report.bank.find((b: { file: string }) => b.file === "00-overview.md");
    expect(overview.tokens).toBeGreaterThan(0);
    expect(overview.path).toBe(`${NEW}/bank/00-overview.md`);
    expect(report.tokens.always_loaded).toBe(overview.tokens);
    expect(report.unfilled.some((u: { file: string }) => u.file === "11-product-context.md")).toBe(true);
    expect(report.hooks.hooks.map((h: { hook: string; installed: boolean; store: string }) => [h.hook, h.installed, h.store])).toEqual([
      ["prepare-commit-msg", true, NEW], ["post-commit", true, NEW],
    ]);
    expect(report.stale).toEqual([]);
  });

  test("sources live in the sidecar, not in the Markdown", async () => {
    const sidecar = await Bun.file(join(repo, NEW, "sources.json")).json() as Sidecar;
    expect(sidecar.sections["02-stack.md"]!.sources).toContain("package.json");
    expect(sidecar.files["package.json"]).toBeTruthy();
    expect(await read(bankFile("02-stack.md"))).not.toContain(sidecar.files["package.json"]!);
  });

  test("a changed source marks its sections stale and leaves the rest fresh", async () => {
    await Bun.write(join(repo, "package.json"), JSON.stringify({ name: "demo", type: "module", dependencies: { express: "^4.19.0", zod: "^3.0.0" } }));
    const names = await staleNames();
    expect(names).toContain("02-stack.md");
    expect(names).not.toContain("10-security.md");
    expect(names).not.toContain("04-decisions.md");
  });

  test("sync regenerates only the stale sections", async () => {
    const untouched = (await stat(bankFile("10-security.md"))).mtimeMs;
    await Bun.sleep(20);
    const { code, out } = await fb(repo, ["sync"], env);
    expect(code).toBe(0);
    expect(out).toMatch(/\d+ of \d+ sections were stale/);
    expect(await read(bankFile("02-stack.md"))).toContain("zod");
    expect((await stat(bankFile("10-security.md"))).mtimeMs).toBe(untouched);
    expect(await staleNames()).toEqual([]);
  });

  test("an edit inside a generated block counts as stale and is replaced", async () => {
    const p = bankFile("10-security.md");
    await Bun.write(p, (await read(p)).replace("## Configuration names", "## EDITED names"));
    expect((await doctorJson()).stale).toContainEqual({ section: "10-security.md", reason: "edited" });
    await fb(repo, ["sync"], env);
    expect(await read(p)).not.toContain("EDITED");
  });

  test("sync --full regenerates fresh sections too", async () => {
    const before = (await stat(bankFile("10-security.md"))).mtimeMs;
    await Bun.sleep(20);
    expect((await fb(repo, ["sync", "--full"], env)).code).toBe(0);
    expect((await stat(bankFile("10-security.md"))).mtimeMs).toBeGreaterThan(before);
  });

  test("a hook left on an old store is reported", async () => {
    const hook = join(repo, ".git", "hooks", "post-commit");
    await Bun.write(hook, (await read(hook)).replaceAll(`--store "${NEW}"`, `--store ".fieldbook"`));
    const report = await doctorJson();
    const post = report.hooks.hooks.find((h: { hook: string }) => h.hook === "post-commit");
    expect(post).toMatchObject({ installed: true, store: ".fieldbook", current: false });
    expect(report.findings.some((f: { message: string }) => f.message.includes("records commits into .fieldbook/"))).toBe(true);
  });
});

describe("stale()", () => {
  const base = (): Sidecar => ({
    schema: 1, store: NEW, tree: "t1", files: { "package.json": "a" },
    sections: { "02-stack.md": { sources: ["package.json"] }, "00-overview.md": { sources: [], tree: true }, "04-decisions.md": { sources: [] } },
  });

  test("nothing is stale when nothing changed", () => {
    expect(stale(base(), base())).toEqual([]);
  });

  test("a file hash, a new source or the tree each mark only their sections", () => {
    const now = base(); now.files["package.json"] = "b";
    expect(stale(base(), now)).toEqual(["02-stack.md"]);
    const added = base(); added.sections["02-stack.md"]!.sources.push("pyproject.toml"); added.files["pyproject.toml"] = "c";
    expect(stale(base(), added)).toEqual(["02-stack.md"]);
    const moved = base(); moved.tree = "t2";
    expect(stale(base(), moved)).toEqual(["00-overview.md"]);
  });

  test("no record, another schema or another store makes everything stale", () => {
    expect(stale(null, base()).length).toBe(3);
    expect(stale({ ...base(), schema: 0 }, base()).length).toBe(3);
    expect(stale({ ...base(), store: ".fieldbook" }, base()).length).toBe(3);
  });

  test("layoutFor places the sidecar inside the store", () => {
    expect(layoutFor("/r", NEW).sources).toBe(`/r/${NEW}/sources.json`);
  });
});

/** The managed rules block of a file, markers included, as an agent loads it. */
async function rulesBlock(path: string): Promise<string> {
  const m = blocks.markers("rules", "html");
  const body = blocks.read(await read(path), m);
  if (body === null) throw new Error(`no rules block in ${path}`);
  return `${m.begin}\n${body}\n${m.end}`;
}

describe("lean rules", () => {
  let repo = "";
  const env = { FIELDBOOK_STORE: NEW, FIELDBOOK_TARGETS: "agents,claude,gemini", FIELDBOOK_RULES: "lean" };
  const human = "Hand-written note above the block.";
  const doctorJson = async (extra: Record<string, string> = {}) => JSON.parse((await fb(repo, ["doctor", "--json"], { FIELDBOOK_STORE: NEW, ...extra })).stdout);

  beforeAll(async () => {
    repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"], env)).code).toBe(0);
  }, 60_000);

  test("modes are validated", () => {
    expect(parseRulesMode(" Lean ")).toBe("lean");
    expect(() => parseRulesMode("tiny")).toThrow("tiny");
  });

  test("every rules file gets a short block that does not import the overview", async () => {
    for (const file of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
      const block = await rulesBlock(join(repo, file));
      expect(block).not.toContain("00-overview.md");
      expect(Math.ceil(block.length / 4)).toBeLessThanOrEqual(120);
    }
    for (const file of ["AGENTS.md", "GEMINI.md"]) {
      const block = await rulesBlock(join(repo, file));
      expect(block).toContain(`${NEW}/bank/memory-index.md`);
      expect(block).toContain(`fieldbook log --new --store ${NEW}`);
      expect(block).toContain(`${NEW}/bank/04-decisions.md`);
    }
    expect(await rulesBlock(join(repo, "CLAUDE.md"))).toContain("@AGENTS.md");
  });

  test("the mode is saved, and the memory index does not claim an import", async () => {
    expect(await read(join(repo, NEW, "config.yml"))).toMatch(/^ {2}mode: lean$/m);
    const index = await read(join(repo, NEW, "bank", "memory-index.md"));
    expect(index).toContain("Nothing here is imported automatically");
  });

  test("the overview does not claim to be imported", async () => {
    const overview = await read(join(repo, NEW, "bank", "00-overview.md"));
    expect(overview).not.toContain("This file is imported into your agent rules");
    expect(overview).toContain("do not import this file");
  });

  test("doctor --json reports the mode, nothing always loaded and nothing stale", async () => {
    const report = await doctorJson();
    expect(report.rules.mode).toBe("lean");
    expect(report.tokens.always_loaded).toBe(0);
    expect(report.stale).toEqual([]);
  });

  test("a later run without the setting keeps lean", async () => {
    expect((await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW })).code).toBe(0);
    expect(await rulesBlock(join(repo, "AGENTS.md"))).not.toContain("00-overview.md");
    expect((await doctorJson()).rules.mode).toBe("lean");
  });

  test("--rules full switches back, rewriting only the managed block", async () => {
    const agents = join(repo, "AGENTS.md");
    await Bun.write(agents, `${human}\n\n${await read(agents)}`);
    expect((await fb(repo, ["sync", "--rules", "full"], { FIELDBOOK_STORE: NEW })).code).toBe(0);
    const text = await read(agents);
    expect(text.startsWith(`${human}\n\n`)).toBe(true);
    expect(await rulesBlock(agents)).toContain("**Before changing anything:**");
    expect(await rulesBlock(join(repo, "CLAUDE.md"))).toContain(`@${NEW}/bank/00-overview.md`);
    expect(await read(join(repo, NEW, "config.yml"))).not.toContain("mode: lean");
    const report = await doctorJson();
    expect(report.rules.mode).toBe("full");
    expect(report.tokens.always_loaded).toBeGreaterThan(0);
    const overview = await read(join(repo, NEW, "bank", "00-overview.md"));
    expect(overview).toContain("This file is imported into your agent rules");
    expect(overview).not.toContain("do not import this file");
  });

  test("the flag wins over the environment", async () => {
    expect((await fb(repo, ["sync", "--rules", "lean"], { FIELDBOOK_STORE: NEW, FIELDBOOK_RULES: "full" })).code).toBe(0);
    expect(await rulesBlock(join(repo, "AGENTS.md"))).not.toContain("00-overview.md");
    expect(await read(join(repo, "AGENTS.md"))).toContain(human);
  });

  test("an unknown mode is an error and writes nothing", async () => {
    const fresh = await newRepo();
    const r = await fb(fresh, ["init", "--yes", "--rules", "tiny"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("tiny");
    expect(await exists(join(fresh, ".fieldbook"))).toBe(false);
  });
});

/** A small but realistic project: several source folders, tests, CI, a
 *  lint config, a README, a manifest and more than one commit. */
async function realisticRepo(kind: "node" | "python"): Promise<string> {
  const repo = await newRepo(async (r) => {
    await rm(join(r, "src"), { recursive: true, force: true });
    await rm(join(r, "package.json"), { force: true });
    const files: Record<string, string> = kind === "node" ? {
      "package.json": JSON.stringify({ name: "shop-api", version: "1.0.0", description: "Small shop API", type: "module", scripts: { test: "node --test" }, dependencies: { express: "^4.19.0", pg: "^8.11.0" }, devDependencies: { eslint: "^9.0.0" } }),
      "src/index.js": "import express from 'express'\nimport { router as items } from './routes/items.js'\nconst app = express()\napp.use('/items', items)\napp.listen(process.env.PORT || 3000)\n",
      "src/routes/items.js": "import { Router } from 'express'\nimport { Item } from '../models/item.js'\nexport const router = Router()\nrouter.get('/', async (req, res) => res.json(await Item.all()))\n",
      "src/models/item.js": "import { db } from '../lib/db.js'\n// TODO: paginate\nexport const Item = { all: () => db.query('select * from items') }\n",
      "src/lib/db.js": "import pg from 'pg'\nexport const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })\n",
      "test/items.test.js": "import test from 'node:test'\ntest('ok', () => {})\n",
      "eslint.config.js": "export default []\n",
      ".gitignore": "node_modules/\n.env\n",
    } : {
      "pyproject.toml": "[project]\nname = \"inventory\"\nversion = \"0.1.0\"\ndescription = \"Inventory service\"\ndependencies = [\"fastapi>=0.110\", \"sqlalchemy>=2.0\"]\n",
      "inventory/__init__.py": "",
      "inventory/main.py": "from fastapi import FastAPI\nfrom inventory.api import router\napp = FastAPI()\napp.include_router(router)\n",
      "inventory/api/__init__.py": "from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.get('/items')\ndef items():\n    return []\n",
      "inventory/db/models.py": "import os\nfrom sqlalchemy.orm import DeclarativeBase\nURL = os.environ.get('DATABASE_URL')\nclass Base(DeclarativeBase):\n    pass\n",
      "tests/test_api.py": "def test_ok():\n    assert True\n",
      ".gitignore": "__pycache__/\n.venv/\n",
    };
    files["README.md"] = "# Sample\n\nA small sample project used to check a fresh store.\n";
    files[".github/workflows/ci.yml"] = "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n";
    for (const [rel, text] of Object.entries(files)) await Bun.write(join(r, rel), text);
  });
  await Bun.write(join(repo, "README.md"), `${await read(join(repo, "README.md"))}\nSecond commit.\n`);
  await git(repo, "commit", "-qam", "docs: expand readme");
  return repo;
}

/** Every bank file and its content. */
async function bankSnapshot(bank: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of await tree(bank)) if (/\.(md|mmd)$/.test(rel)) out[rel] = await read(join(bank, rel));
  return out;
}

describe("a fresh store is not stale", () => {
  test("init then doctor --json on a Python project with the default store", async () => {
    const repo = await realisticRepo("python");
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const report = JSON.parse((await fb(repo, ["doctor", "--json"])).stdout);
    expect(report.stale).toEqual([]);
  }, 60_000);

  describe("a Node project set up the way a hosting tool does it", () => {
    let repo = "";
    const env = { FIELDBOOK_STORE: NEW, FIELDBOOK_TARGETS: "agents,claude", FIELDBOOK_RULES: "lean" };
    const staleNow = async () => JSON.parse((await fb(repo, ["doctor", "--json"], env)).stdout).stale;

    beforeAll(async () => {
      repo = await realisticRepo("node");
      expect((await fb(repo, ["init", "--yes"], env)).code).toBe(0);
    }, 60_000);

    test("init then doctor --json reports nothing stale", async () => {
      expect(await staleNow()).toEqual([]);
    });

    test("sync right after init regenerates nothing", async () => {
      const before = await bankSnapshot(join(repo, NEW, "bank"));
      const { code, out } = await fb(repo, ["sync"], env);
      expect(code).toBe(0);
      expect(out).toMatch(/ 0 of \d+ sections were stale/);
      expect(await bankSnapshot(join(repo, NEW, "bank"))).toEqual(before);
      expect(await staleNow()).toEqual([]);
    });

    test("agent files written after init do not make the bank stale", async () => {
      await mkdir(join(repo, ".harness"), { recursive: true });
      await Bun.write(join(repo, ".harness", "context.md"), "# Project context\n");
      await Bun.write(join(repo, ".harness", "README.md"), "# Engine files\n");
      await Bun.write(join(repo, ".harness", "index", "map.json"), "{}\n");
      await Bun.write(join(repo, "CLAUDE.md"), `${await read(join(repo, "CLAUDE.md"))}\n@.harness/context.md\n`);
      await Bun.write(join(repo, "AGENTS.md"), `${await read(join(repo, "AGENTS.md"))}\nMore rules.\n`);
      await Bun.write(join(repo, ".claude", "rules", "api.md"), "API rules.\n");
      expect(await staleNow()).toEqual([]);
    });

    test("a new source file still marks the tree sections stale", async () => {
      await Bun.write(join(repo, "src", "lib", "cache.js"), "export const cache = new Map()\n");
      const names = (await staleNow()).map((x: { section: string }) => x.section);
      expect(names).toContain("00-overview.md");
      expect(names).toContain("01-architecture.md");
    });
  });

  test("agent context is recognised by path", () => {
    for (const rel of ["AGENTS.md", "CLAUDE.md", "src/CLAUDE.md", "CLAUDE.local.md", ".gitignore", ".claude/rules/api.md", ".cursor/rules/fieldbook.mdc", ".github/copilot-instructions.md"]) {
      expect(isAgentContext(rel)).toBe(true);
    }
    expect(isAgentContext(`${NEW}/bank/00-overview.md`, NEW)).toBe(true);
    // .harness/ is the host engine's folder, wherever the store is.
    for (const rel of [".harness/context.md", ".harness/README.md", ".harness/reviews/r1.md", ".harness/profile.md"]) {
      expect(isAgentContext(rel, NEW)).toBe(true);
      expect(isAgentContext(rel)).toBe(true);
    }
    // Only at the repository root.
    expect(isAgentContext("pkg/.harness/context.md")).toBe(false);
    for (const rel of ["src/index.js", "README.md", ".github/workflows/ci.yml", "pkg/.gitignore"]) {
      expect(isAgentContext(rel, NEW)).toBe(false);
    }
  });
});

/** Hash every file the way the migration does, so a test can forge an
 *  inventory that matches a real store byte for byte. */
async function inventoryOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of await tree(dir)) {
    const info = await stat(join(dir, rel));
    if (info.isFile() && !rel.split("/").pop()!.startsWith(".write.lock")) out[rel] = Bun.hash(await Bun.file(join(dir, rel)).arrayBuffer()).toString(16);
  }
  return out;
}

describe("a forged migration marker", () => {
  const marker = (repo: string, store: string, value: unknown) => Bun.write(join(repo, store, ".migrating.json"), JSON.stringify(value));

  test("forged marker cannot write a command into the git hooks", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await rm(join(repo, ".fieldbook"), { recursive: true, force: true });
    const pwned = join(repo, "pwned");
    await marker(repo, ".memory", { from: ".fieldbook", to: `x"; touch ${pwned}; "`, inventory: {} });
    const r = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
    expect(r.code).toBe(1);
    const hook = await read(join(repo, ".git", "hooks", "post-commit"));
    expect(hook).not.toContain("touch");
    expect(hook).toContain(`--store ".fieldbook"`);
    await Bun.write(join(repo, "src", "extra.js"), "export const x = 1\n");
    await git(repo, "add", "src/extra.js");
    await git(repo, "commit", "-qm", "feat: extra");
    expect(await exists(pwned)).toBe(false);
  }, 60_000);

  test("a marker recording another destination is ignored", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await rm(join(repo, ".fieldbook"), { recursive: true, force: true });
    await marker(repo, ".memory", { from: ".fieldbook", to: "elsewhere", inventory: {} });
    await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
    expect(await read(join(repo, ".git", "hooks", "post-commit"))).toContain(`--store ".fieldbook"`);
    expect(await read(join(repo, ".gitignore"))).not.toContain("elsewhere");
  }, 60_000);

  test("a marker with a malformed inventory is ignored", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await rm(join(repo, ".fieldbook"), { recursive: true, force: true });
    for (const inventory of [null, ["a"], { a: 5 }]) {
      await marker(repo, ".memory", { from: ".fieldbook", to: ".memory", inventory });
      const r = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
      expect(r.out).not.toContain("TypeError");
      expect(r.out).toContain("No fieldbook store at .memory/");
      expect(await read(join(repo, ".git", "hooks", "post-commit"))).toContain(`--store ".fieldbook"`);
    }
  }, 60_000);

  test("a forged inventory cannot get an old store deleted that was never copied", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const original = await tree(join(repo, ".fieldbook"));
    await Bun.write(join(repo, ".memory", "config.yml"), "version: 1\n");
    await marker(repo, ".memory", { from: ".fieldbook", to: ".memory", inventory: await inventoryOf(join(repo, ".fieldbook")) });
    const r = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
    expect(r.code).toBe(1);
    expect(await tree(join(repo, ".fieldbook"))).toEqual(original);
  }, 60_000);

  test("resuming refuses an old store that is a symlink or a file", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const outside = await mkdtemp(join(tmpdir(), "fieldbook-outside-"));
    temps.push(outside);
    await Bun.write(join(outside, "keep.md"), "outside the repository\n");
    await rm(join(repo, ".fieldbook"), { recursive: true, force: true });
    await symlink(outside, join(repo, ".fieldbook"));
    await marker(repo, ".memory", { from: ".fieldbook", to: ".memory", inventory: await inventoryOf(outside) });
    let r = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("symlink");
    expect(await exists(join(repo, ".fieldbook"))).toBe(true);
    expect(await read(join(outside, "keep.md"))).toContain("outside");

    await rm(join(repo, ".fieldbook"));
    await Bun.write(join(repo, ".fieldbook"), "a file\n");
    r = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".memory" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("not a directory");
    expect(r.out).not.toContain("ENOTDIR");
  }, 60_000);

  test("hooks.install and updateReferences refuse an unsafe store themselves", async () => {
    const repo = await newRepo();
    const saved = process.env.FIELDBOOK_HOME;
    process.env.FIELDBOOK_HOME = home;
    try {
      await expect(installHooks(repo, `x"; touch /nonexistent; "`)).rejects.toThrow();
      await expect(updateReferences(repo, ".fieldbook", "a b")).rejects.toThrow();
      await expect(updateReferences(repo, "../up", ".memory")).rejects.toThrow();
      expect(await exists(join(repo, ".git", "hooks", "post-commit"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.FIELDBOOK_HOME; else process.env.FIELDBOOK_HOME = saved;
    }
  });

  test("replacements insert a path literally, even with $ patterns", () => {
    expect(rewriteStorePath("see .fieldbook/bank", ".fieldbook", "a$&b$'c")).toBe("see a$&b$'c/bank");
    const m = blocks.markers("x");
    expect(blocks.upsert(`${m.begin}\nold\n${m.end}\n`, m, "cost $& and $' and $1")).toContain("cost $& and $' and $1");
  });
});

describe("a nested store under .github", () => {
  const env = { FIELDBOOK_STORE: ".github/fb" };

  test("only the store and agent paths are skipped, not the rest of the folder", () => {
    expect(isAgentContext(".github/workflows/ci.yml", ".github/fb")).toBe(false);
    expect(isAgentContext(".config/app.js", ".config/fb")).toBe(false);
    expect(isAgentContext(".github/fb/bank/00-overview.md", ".github/fb")).toBe(true);
    expect(isAgentContext(".github/copilot-instructions.md", ".github/fb")).toBe(true);
  });

  test("nested store under .github: a CI change marks the stack section stale", async () => {
    const repo = await realisticRepo("node");
    expect((await fb(repo, ["init", "--yes"], env)).code).toBe(0);
    const staleNames = async () => (JSON.parse((await fb(repo, ["doctor", "--json"], env)).stdout).stale as { section: string }[]).map((x) => x.section);
    expect(await staleNames()).toEqual([]);
    await Bun.write(join(repo, ".github", "workflows", "release.yml"), "name: release\non: push\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm publish\n");
    expect(await staleNames()).toContain("02-stack.md");
  }, 60_000);

  test("a cited file the scan skipped is hashed directly, not folded into the tree", async () => {
    const repo = await realisticRepo("node");
    const s = await runScan(repo, structuredClone(DEFAULTS));
    s.sourceFiles = s.sourceFiles.filter((f) => f !== ".github/workflows/ci.yml");
    const record = sectionSources(s)["02-stack.md"]!;
    expect(record.sources).toContain(".github/workflows/ci.yml");
    expect(record.tree).toBeUndefined();
    const built = await buildSidecar(layoutFor(repo), s);
    expect(built.files[".github/workflows/ci.yml"]).not.toBe("missing");
  });
});

describe("active context freshness", () => {
  test("branch change makes 09-active-context.md stale, and so does a new task log", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const staleNames = async () => (JSON.parse((await fb(repo, ["doctor", "--json"])).stdout).stale as { section: string }[]).map((x) => x.section);
    expect(await staleNames()).toEqual([]);
    await git(repo, "checkout", "-qb", "feature/other");
    expect(await staleNames()).toEqual(["09-active-context.md"]);
    expect((await fb(repo, ["sync"])).code).toBe(0);
    expect(await read(join(repo, ".fieldbook", "bank", "09-active-context.md"))).toContain("feature/other");
    expect(await staleNames()).toEqual([]);
    expect((await fb(repo, ["log", "--new", "--title", "a new task"])).code).toBe(0);
    expect(await staleNames()).toContain("09-active-context.md");
  }, 60_000);
});

describe("migration and hand-written bank text", () => {
  test("only generated blocks are rewritten", () => {
    const text = [
      "Hand-written: see .fieldbook/bank/04-decisions.md first.",
      "<!-- BEGIN fieldbook:generated:overview -->",
      "Append a task entry to `.fieldbook/logs/hot/`.",
      "<!-- END fieldbook:generated:overview -->",
      "More prose about .fieldbook/ here.",
    ].join("\n");
    const out = rewriteGeneratedBlocks(text, ".fieldbook", NEW);
    expect(out).toContain("Hand-written: see .fieldbook/bank/04-decisions.md first.");
    expect(out).toContain("More prose about .fieldbook/ here.");
    expect(out).toContain(`Append a task entry to \`${NEW}/logs/hot/\`.`);
  });
});

describe("a malformed sources.json", () => {
  test("null-sections sidecar: sync, init and doctor treat everything as stale", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const sidecar = join(repo, ".fieldbook", "sources.json");
    const shapes = [
      { schema: 1, store: ".fieldbook", tree: "x", files: null, sections: null },
      { schema: 1, store: ".fieldbook", tree: "x", files: {}, sections: { "02-stack.md": null } },
      { schema: 1, store: ".fieldbook", tree: "x", files: {}, sections: { "02-stack.md": { sources: "x" } } },
      { schema: 1, store: ".fieldbook", tree: "x", files: [], sections: [] },
    ];
    for (const shape of shapes) {
      await Bun.write(sidecar, JSON.stringify(shape));
      const doctor = await fb(repo, ["doctor", "--json"]);
      expect(doctor.code).toBe(0);
      expect(JSON.parse(doctor.stdout).stale.length).toBeGreaterThan(5);
      await Bun.write(sidecar, JSON.stringify(shape));
      expect((await fb(repo, ["sync"])).code).toBe(0);
      await Bun.write(sidecar, JSON.stringify(shape));
      expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    }
  }, 60_000);
});

/** Run migrateStore in a child process with the given seams, written as
 *  the body of an object literal that can use FB (the old store path). */
async function migrateWith(repo: string, seams: string) {
  const script = `
    import { migrateStore } from ${JSON.stringify(STORE_TS)};
    import { layoutFor } from ${JSON.stringify(PATHS_TS)};
    import { join } from "node:path";
    const root = process.env.FB_ROOT;
    const FB = join(root, ".fieldbook");
    const line = await migrateStore(root, layoutFor(root, ${JSON.stringify(NEW)}), { ${seams} });
    console.log(line);
  `;
  const r = await $`bun -e ${script}`.cwd(repo).env(cleanEnv({ FB_ROOT: repo })).quiet().nothrow();
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

describe("staging directories", () => {
  test("only exact stage names with no live owner are removed", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const parent = join(repo, ".harness");
    const keepName = join(parent, ".memory.migrate-notes");
    const live = join(parent, `.memory.migrate-${crypto.randomUUID()}`);
    const dead = join(parent, `.memory.migrate-${crypto.randomUUID()}`);
    const other = join(parent, `.memoryx.migrate-${crypto.randomUUID()}`);
    for (const dir of [keepName, live, dead, other]) await Bun.write(join(dir, "file.md"), "keep?\n");
    // The test runner is alive, so a stage it owns belongs to a live move.
    await Bun.write(`${live}.lock`, `${process.pid}:test`);
    const { code } = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(code).toBe(0);
    expect(await exists(keepName)).toBe(true);
    expect(await exists(live)).toBe(true);
    expect(await exists(other)).toBe(true);
    expect(await exists(dead)).toBe(false);
  }, 60_000);
});

describe("copying while something writes to the store", () => {
  test("a write during the copy is retried once and the move completes", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const r = await migrateWith(repo, `afterInventory: async (attempt) => {
      if (attempt === 1) await Bun.write(join(FB, "bank", "06-gotchas.md"), "changed during the copy\\n");
      console.log("attempt " + attempt);
    }`);
    expect(r.out).toContain("attempt 2");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Moved store");
    expect(await read(join(repo, NEW, "bank", "06-gotchas.md"))).toBe("changed during the copy\n");
  }, 60_000);

  test("a store that keeps changing gives a clear message and stays put", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const r = await migrateWith(repo, `afterInventory: async (attempt) => {
      await Bun.write(join(FB, "bank", "06-gotchas.md"), "change " + attempt + "\\n");
    }`);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("changed while it was being copied");
    expect(r.out).not.toContain("no such file or directory");
    expect(await exists(join(repo, ".fieldbook", "config.yml"))).toBe(true);
    expect(await exists(join(repo, NEW))).toBe(false);
  }, 60_000);

  test("atomic-write temp files are neither compared nor copied", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const temp = `.06-gotchas.md.12345.${crypto.randomUUID()}.tmp`;
    await Bun.write(join(repo, ".fieldbook", "bank", temp), "half written\n");
    const r = await fb(repo, ["sync"], { FIELDBOOK_STORE: NEW });
    expect(r.code).toBe(0);
    expect(await exists(join(repo, NEW, "bank", temp))).toBe(false);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
  }, 60_000);
});

describe("a move left unfinished in another store", () => {
  test("a later run with a different store warns about it", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const r0 = await migrateWith(repo, `afterRename: () => process.kill(process.pid, "SIGKILL")`);
    expect(r0.code).not.toBe(0);
    expect(await exists(join(repo, NEW, ".migrating.json"))).toBe(true);
    const viaDefault = await fb(repo, ["sync"]);
    expect(viaDefault.out).toContain(`unfinished move from .fieldbook/ to ${NEW}/`);
    const viaOther = await fb(repo, ["sync"], { FIELDBOOK_STORE: ".other" });
    expect(viaOther.out).toContain(`unfinished move from .fieldbook/ to ${NEW}/`);
  }, 60_000);
});

describe("global flag values", () => {
  test("--store --yes is refused instead of taking --yes as the store", async () => {
    const repo = await newRepo();
    const r = await fb(repo, ["init", "--store", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("--store needs");
    expect(await exists(join(repo, "--yes"))).toBe(false);
    expect(await exists(join(repo, ".fieldbook"))).toBe(false);
    expect(flagValue(["--store", "--yes"], "--store")).toBe("");
    expect(flagValue(["--store=-x"], "--store")).toBe("");
    expect(stripGlobalFlags(["--store", "--yes"])).toEqual(["--yes"]);
  });
});

describe("doctor --json with a bad store", () => {
  test("an invalid --store prints the uninitialized JSON shape with an error", async () => {
    const repo = await newRepo();
    for (const [args, env] of [
      [["doctor", "--json", "--store", "../x"], {}],
      [["doctor", "--json", "--store"], {}],
      [["doctor", "--json"], { FIELDBOOK_STORE: "a b" }],
    ] as [string[], Record<string, string>][]) {
      const r = await fb(repo, args, env);
      expect(r.code).toBe(1);
      const report = JSON.parse(r.stdout);
      expect(report).toMatchObject({ schema: 1, initialized: false });
      expect(typeof report.error).toBe("string");
    }
  }, 60_000);
});

describe("exact staleness", () => {
  test("a README-only commit and a one-function commit leave the bank fresh; a new route marks the route sections stale", async () => {
    const repo = await realisticRepo("node");
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "chore: add fieldbook");
    // Each commit without a task trailer writes a skeleton task log, and
    // 09-active-context.md lists recent logs, so it is genuinely affected.
    const staleNames = async () => (JSON.parse((await fb(repo, ["doctor", "--json"])).stdout).stale as { section: string }[]).map((x) => x.section).filter((x) => x !== "09-active-context.md");
    expect(await staleNames()).toEqual([]);

    await Bun.write(join(repo, "README.md"), `${await read(join(repo, "README.md"))}\nA third paragraph.\n`);
    await git(repo, "commit", "-qam", "docs: more readme");
    expect(await staleNames()).toEqual([]);

    await Bun.write(join(repo, "src", "lib", "db.js"), `${await read(join(repo, "src", "lib", "db.js"))}export function close() { return db.end() }\n`);
    await git(repo, "commit", "-qam", "feat: close the pool");
    expect(await staleNames()).toEqual([]);

    await Bun.write(join(repo, "src", "routes", "items.js"), `${await read(join(repo, "src", "routes", "items.js"))}router.post('/', async (req, res) => res.status(201).end())\n`);
    await git(repo, "commit", "-qam", "feat: create items");
    const names = await staleNames();
    expect(names).toContain("08-system-patterns.md");
    expect(names.some((n) => n.startsWith("features/"))).toBe(true);
    expect(names).not.toContain("02-stack.md");
    expect(names).not.toContain("03-conventions.md");
  }, 60_000);
});

describe("activity label", () => {
  test("names the newest commit's real age, not the mining window", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const active = await read(join(repo, ".fieldbook", "bank", "09-active-context.md"));
    expect(active).not.toContain("months ago");
    expect(active).toMatch(/newest commit (just now|\d+ minutes? ago)/);
  });
});

describe("hot log dates", () => {
  test("a commit just after local midnight is filed under its local date", async () => {
    const repo = await newRepo();
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    await Bun.write(join(repo, "src", "late.js"), "export const late = true\n");
    const date = "2026-12-10T01:45:00+05:30";
    await $`git add -A`.cwd(repo).env(cleanEnv()).quiet();
    await $`git commit -qm ${"feat: late night"}`.cwd(repo).env(cleanEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })).quiet();
    const logs = (await readdir(join(repo, ".fieldbook", "logs", "hot"))).filter((n) => n.endsWith(".md"));
    expect(logs.some((n) => n.startsWith("2026-12-10-"))).toBe(true);
    expect(logs.some((n) => n.startsWith("2026-12-09-"))).toBe(false);
  }, 60_000);
});

describe("conventions", () => {
  test("list only pattern-derived conventions, never raw commit subjects", async () => {
    const repo = await realisticRepo("node");
    await Bun.write(join(repo, "test", "note.test.js"), "import test from 'node:test'\ntest('note', () => {})\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "Add note model test");
    expect((await fb(repo, ["init", "--yes"])).code).toBe(0);
    const conventions = await read(join(repo, ".fieldbook", "bank", "03-conventions.md"));
    expect(conventions).not.toContain("Add note model test");
    expect(conventions).not.toContain("docs: expand readme");
    expect(conventions).toContain("ESLint");
  }, 60_000);
});

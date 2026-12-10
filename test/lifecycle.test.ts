/** End-to-end: a real repository, real commits, real hooks.
 *
 *  These are the behaviours that unit tests cannot prove, and the ones
 *  that broke first when they were not covered. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

$.throws(false);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let repo = "";
let home = "";

async function fb(...args: string[]) {
  const r = await $`bun run ${CLI} ${args}`.cwd(repo).env({ ...process.env, FIELDBOOK_HOME: home, NO_COLOR: "1" }).quiet().nothrow();
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
async function git(...args: string[]) {
  const r = await $`git ${args}`.cwd(repo).quiet().nothrow();
  return r.stdout.toString().trim();
}
async function hotFiles(): Promise<string[]> {
  try { return (await readdir(join(repo, ".fieldbook", "logs", "hot"))).filter((f) => f.endsWith(".md")); }
  catch { return []; }
}
async function hotEntry(id: string): Promise<string> {
  const files = await hotFiles();
  const hit = files.find((f) => f.includes(id));
  return hit ? Bun.file(join(repo, ".fieldbook", "logs", "hot", hit)).text() : "";
}
async function onlyEntry(): Promise<string> {
  const files = await hotFiles();
  return Bun.file(join(repo, ".fieldbook", "logs", "hot", files[0]!)).text();
}
const idOf = (text: string) => /^id:\s*(\S+)/m.exec(text)?.[1] ?? "";
const commitsOf = (text: string) => (/^commits:\s*\[(.*)\]/m.exec(text)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), "fieldbook-test-"));
  home = await mkdtemp(join(tmpdir(), "fieldbook-home-"));
  await mkdir(join(repo, "src"), { recursive: true });
  await Bun.write(join(repo, "package.json"), JSON.stringify({ name: "demo", type: "module", dependencies: { express: "^4.19.0" } }));
  await Bun.write(join(repo, "src", "index.js"), "import './store.js'\nexport const port = process.env.PORT\n");
  await Bun.write(join(repo, "src", "store.js"), "export const store = new Map()\n");
  await git("init", "-q", ".");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "Tester");
  await git("add", "-A");
  await git("commit", "-qm", "feat: first");
});

afterAll(async () => {
  await rm(repo, { recursive: true, force: true }).catch(() => {});
  await rm(home, { recursive: true, force: true }).catch(() => {});
});

describe("init", () => {
  test("writes the store, the rules and the hooks", async () => {
    const { code, out } = await fb("init", "--yes");
    expect(code).toBe(0);
    expect(out).toContain("bank files written");
    for (const f of ["config.yml", "bank/00-overview.md", "bank/04-decisions.md", "bank/07-project-brief.md", "bank/08-system-patterns.md", "bank/memory-index.md", "bank/flow.mmd", "bank/er.mmd"]) {
      expect(await Bun.file(join(repo, ".fieldbook", f)).exists()).toBe(true);
    }
    expect(await Bun.file(join(repo, "AGENTS.md")).exists()).toBe(true);
    expect(await Bun.file(join(repo, ".git", "hooks", "post-commit")).exists()).toBe(true);
    expect(await Bun.file(join(repo, ".git", "hooks", "prepare-commit-msg")).exists()).toBe(true);
  });

  test("the rules import the bank rather than pointing at it", async () => {
    const agents = await Bun.file(join(repo, "AGENTS.md")).text();
    expect(agents).toContain("@.fieldbook/bank/00-overview.md");
    expect(agents).toContain("BEGIN fieldbook:rules");
  });

  test("the generated index is gitignored", async () => {
    const gi = await Bun.file(join(repo, ".gitignore")).text();
    expect(gi).toContain(".fieldbook/index.json");
  });

  test("the scan found the real stack and modules", async () => {
    const stack = await Bun.file(join(repo, ".fieldbook", "bank", "02-stack.md")).text();
    expect(stack).toContain("express");
    const arch = await Bun.file(join(repo, ".fieldbook", "bank", "01-architecture.md")).text();
    expect(arch).toContain("src");
    const brief = await Bun.file(join(repo, ".fieldbook", "bank", "07-project-brief.md")).text();
    expect(brief).toContain("demo");
    expect(brief).toContain("source");
    const index = await Bun.file(join(repo, ".fieldbook", "bank", "memory-index.md")).text();
    expect(index).toContain("Estimated tokens");
  });

  test("running init again migrates through sync without losing human text", async () => {
    const overview = join(repo, ".fieldbook", "bank", "00-overview.md");
    await Bun.write(overview, (await Bun.file(overview).text()) + "\nHuman upgrade note.\n");
    const { code, out } = await fb("init");
    expect(code).toBe(0);
    expect(out).toContain("migrating it with sync");
    expect(await Bun.file(overview).text()).toContain("Human upgrade note.");
  });
});

describe("the write path", () => {
  let taskId = "";

  test("a commit with no entry gets a skeleton and is never blocked", async () => {
    await git("add", "-A");
    await git("commit", "-qm", "chore: add fieldbook");
    expect(await git("log", "-1", "--format=%s")).toBe("chore: add fieldbook");
    const entry = await onlyEntry();
    expect(entry).toContain("origin: inferred");
    expect(entry).toContain("TODO:enrich");
  });

  test("the skeleton shows up as pending", async () => {
    const { out } = await fb("pending");
    expect(out).toContain("a narrative");
  });

  test("log --new opens a task", async () => {
    await git("checkout", "-qb", "feat/cache");
    const { code, out } = await fb("log", "--new", "--title", "Redis session cache", "--durable");
    expect(code).toBe(0);
    taskId = /t-[a-z0-9]{6}/.exec(out)?.[0] ?? "";
    expect(taskId).toMatch(/^t-/);
    expect(await hotEntry(taskId)).toContain("durable: true");
  });

  test("prepare-commit-msg stamps the task into a commit trailer", async () => {
    const p = join(repo, ".fieldbook", "logs", "hot");
    const files = await readdir(p);
    const f = join(p, files.find((x) => x.includes(taskId))!);
    const text = (await Bun.file(f).text()).replace(/## Why\n\n<!--[\s\S]*?-->/, "## Why\n\nThree pods broke session affinity.");
    await Bun.write(f, text);

    await Bun.write(join(repo, "src", "store.js"), "import Redis from 'ioredis'\nexport const store = new Redis()\n");
    await git("add", "src/store.js");
    await git("commit", "-qm", "feat(cache): redis");

    expect(await git("log", "-1", "--format=%B")).toContain(`Fieldbook-Task: ${taskId}`);
  });

  test("post-commit attaches the sha and the diff stat", async () => {
    const entry = await hotEntry(taskId);
    expect(commitsOf(entry)).toHaveLength(1);
    expect(entry).toMatch(/diff_stat: \{added: [1-9]/);
    expect(entry).toContain("src/store.js");
  });

  test("a task accumulates every commit until it is closed", async () => {
    // The regression this guards: closing a task on its first commit
    // splits one piece of work into a real entry plus orphan skeletons.
    const before = (await hotFiles()).length;
    await Bun.write(join(repo, "src", "store.js"), "import Redis from 'ioredis'\nexport const store = new Redis()\nexport const ttl = 3600\n");
    await git("add", "-A");
    await git("commit", "-qm", "refactor(cache): ttl");

    expect(commitsOf(await hotEntry(taskId))).toHaveLength(2);
    expect((await hotFiles()).length).toBe(before);
  });

  test("fieldbook's own files stay out of the record", async () => {
    expect(await hotEntry(taskId)).not.toContain(".fieldbook/bank");
  });

  test("the entry reads as enriched once it has a Why", async () => {
    expect(await hotEntry(taskId)).toContain("enriched: true");
  });

  test("log --close ends the task, so the next commit starts fresh", async () => {
    await fb("log", "--close");
    const before = (await hotFiles()).length;
    await Bun.write(join(repo, "src", "extra.js"), "export const x = 1\n");
    await git("add", "-A");
    await git("commit", "-qm", "chore: unrelated");
    expect((await hotFiles()).length).toBe(before + 1);
  });

  test("secrets are redacted before anything reaches disk", async () => {
    const p = join(repo, ".fieldbook", "logs", "hot");
    const f = join(p, (await readdir(p)).find((x) => x.includes(taskId))!);
    await Bun.write(f, (await Bun.file(f).text()) + "\nStaging used AKIAIOSFODNN7EXAMPLE and redis://u:pw@h:6379/0.\n");
    await Bun.write(join(repo, "src", "extra.js"), "export const x = 2\n");
    await git("add", "-A");
    await git("commit", "-qm", "chore: touch");
    await fb("doctor", "--fix");

    const after = await hotEntry(taskId);
    expect(after).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(after).toContain("[REDACTED:");
  });
});

describe("retention", () => {
  test("routine entries digest automatically and durable ones wait", async () => {
    const dir = join(repo, ".fieldbook", "logs", "hot");
    const old = new Date(Date.now() - 45 * 864e5).toISOString();
    for (const f of await readdir(dir)) {
      if (!f.endsWith(".md")) continue;
      const p = join(dir, f);
      await Bun.write(p, (await Bun.file(p).text()).replace(/^date: .*$/m, `date: ${old}`));
    }

    const before = await hotFiles();
    const durableCount = (await Promise.all(before.map((f) => Bun.file(join(dir, f)).text())))
      .filter((t) => /^durable: true/m.test(t)).length;
    expect(durableCount).toBeGreaterThan(0);

    const { code, out } = await fb("prune", "--include-dirty");
    expect(code).toBe(0);
    expect(out).toContain("digested");

    // Durable entries survive a non-interactive prune rather than being
    // silently decided for you.
    expect((await hotFiles()).length).toBe(durableCount);
    const digests = await readdir(join(repo, ".fieldbook", "logs", "digest"));
    expect(digests.some((f) => /^\d{4}-\d{2}\.md$/.test(f))).toBe(true);
  });

  test("promotion lifts the decision into the permanent bank", async () => {
    const entry = await onlyEntry();
    const id = idOf(entry);
    const { code } = await fb("promote", id);
    expect(code).toBe(0);

    const adrs = await Bun.file(join(repo, ".fieldbook", "bank", "04-decisions.md")).text();
    expect(adrs).toContain("ADR-001");
    expect(adrs).toContain("Three pods broke session affinity.");
    expect(adrs).not.toContain("TODO:enrich");
    expect(await hotEntry(id)).toContain("promoted_to: ADR-001");
  });

  test("the same entry cannot be promoted twice", async () => {
    const { code, out } = await fb("promote", idOf(await onlyEntry()));
    expect(code).not.toBe(0);
    expect(out).toContain("already promoted");
  });
});

describe("reading it back", () => {
  test("search finds the promoted decision and ranks the bank first", async () => {
    const { code, out } = await fb("search", "session affinity", "--json");
    expect(code).toBe(0);
    const hits = JSON.parse(out) as { path: string; kind: string }[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.kind).toBe("bank");
  });

  test("doctor reports a clean store", async () => {
    const { out } = await fb("doctor");
    expect(out).not.toContain("✗");
  });

  test("sync refreshes generated blocks and leaves hand edits alone", async () => {
    const p = join(repo, ".fieldbook", "bank", "06-gotchas.md");
    await Bun.write(p, (await Bun.file(p).text()) + "\n\n## My own note\n\nDo not delete this.\n");
    const { code } = await fb("sync");
    expect(code).toBe(0);
    expect(await Bun.file(p).text()).toContain("Do not delete this.");
  });

  test("uninstall removes the hooks and leaves the store", async () => {
    const { code } = await fb("uninstall");
    expect(code).toBe(0);
    const hook = await Bun.file(join(repo, ".git", "hooks", "post-commit")).text();
    expect(hook).not.toContain("fieldbook hook");
    expect(await Bun.file(join(repo, ".fieldbook", "config.yml")).exists()).toBe(true);
  });
});

describe("sync never eats what you wrote", () => {
  test("interview answers and hand edits survive a resync", async () => {
    // The regression this guards: curated prose written inside a
    // generated block is silently overwritten the first time anyone
    // runs sync, which is the exact failure managed blocks exist to
    // prevent.
    const overview = join(repo, ".fieldbook", "bank", "00-overview.md");
    const glossary = join(repo, ".fieldbook", "bank", "05-glossary.md");

    const before = await Bun.file(overview).text();
    // Edit the curated area, the way a person or an enriching agent would.
    await Bun.write(overview, before.replace(
      /## Before you change anything\n\n<!-- TODO:enrich -->\n_[^\n]*_/,
      "## Before you change anything\n\n**Do not touch:** the retry queue ordering guarantee.",
    ));
    expect(await Bun.file(overview).text()).toContain("retry queue ordering guarantee");
    await Bun.write(glossary, "# Glossary\n\n**Settlement window.** Not the banking sense.\n");

    await fb("sync");

    expect(await Bun.file(overview).text()).toContain("the retry queue ordering guarantee");
    expect(await Bun.file(glossary).text()).toContain("Not the banking sense.");
  });

  test("an edit inside a generated block is replaced, as documented", async () => {
    const stack = join(repo, ".fieldbook", "bank", "02-stack.md");
    await Bun.write(stack, (await Bun.file(stack).text()).replace("### ", "### EDITED "));
    await fb("sync");
    expect(await Bun.file(stack).text()).not.toContain("EDITED");
  });

  test("generated facts still refresh when the code changes", async () => {
    await mkdir(join(repo, "src", "billing"), { recursive: true });
    await Bun.write(join(repo, "src", "billing", "invoice.js"), "import '../store.js'\nexport const invoice = 1\n");
    await fb("sync");
    expect(await Bun.file(join(repo, ".fieldbook", "bank", "01-architecture.md")).text()).toContain("src/billing");
  });
});

import { describe, expect, test } from "bun:test";
import * as fm from "../src/util/fm.ts";
import * as blocks from "../src/util/blocks.ts";
import { redact, entropy, sniff } from "../src/redact.ts";
import { section, isEnriched, digestLine } from "../src/logs/digest.ts";
import { newId, serializeEntry, blank } from "../src/logs/entry.ts";
import { styleOf, relativeTime } from "../src/git/mine.ts";
import { safeCommitText, taskFromMessage } from "../src/hooks/run.ts";
import { search, type Index } from "../src/indexer.ts";
import { scanDetails, erDiagram } from "../src/scan/details.ts";
import { featureGroups } from "../src/bank/write.ts";
import { parseToml } from "../src/scan/toml.ts";
import { detect as detectStacks } from "../src/scan/manifests.ts";
import type { Scan } from "../src/scan/index.ts";
import { mkdtemp, mkdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutFor } from "../src/paths.ts";
import { apply as applyPrune } from "../src/commands/prune.ts";
import * as entries from "../src/logs/entry.ts";
import * as digests from "../src/logs/digest.ts";
import { atomicTempPath, withLock } from "../src/util/fs.ts";

describe("Windows paths", () => {
  test("builds layouts and sibling atomic temp files with win32 semantics", () => {
    const layout = layoutFor("C:\\work\\api");
    expect(layout.config).toBe("C:\\work\\api\\.fieldbook\\config.yml");
    expect(atomicTempPath(layout.config, "id", 42)).toBe("C:\\work\\api\\.fieldbook\\.config.yml.42.id.tmp");
  });
});

describe("write lock", () => {
  test("does not retry work that throws EEXIST", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-lock-error-"));
    let calls = 0;
    const error = Object.assign(new Error("work failed"), { code: "EEXIST" });
    try {
      await expect(withLock(root, async () => {
        calls++;
        throw error;
      })).rejects.toBe(error);
      expect(calls).toBe(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("stale lock waiters never run work concurrently", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-lock-race-"));
    try {
      const lock = join(root, ".write.lock");
      await Bun.write(lock, "stale");
      const stale = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await utimes(lock, stale, stale);

      let active = 0;
      let peak = 0;
      const work = async () => {
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(40);
        active--;
      };
      await Promise.all([withLock(root, work), withLock(root, work)]);
      expect(peak).toBe(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("frontmatter", () => {
  test("round-trips through parse and serialize", () => {
    const text = fm.compose({ id: "t-abc", commits: ["a1b2", "c3d4"], durable: true }, "## Why\n\nBecause.");
    const { front, body } = fm.parse(text);
    expect(front.id).toBe("t-abc");
    expect(front.commits).toEqual(["a1b2", "c3d4"]);
    expect(front.durable).toBe(true);
    expect(body.trim()).toBe("## Why\n\nBecause.");
  });

  test("quotes values YAML would otherwise reinterpret", () => {
    const out = fm.serialize({ title: "feat(cache): redis", other: "true", n: "12" });
    expect(out).toContain('title: "feat(cache): redis"');
    expect(out).toContain('other: "true"');
    expect(out).toContain('n: "12"');
  });

  test("round-trips YAML-shaped strings without changing their type", () => {
    const values = ["89646e6", "1e3", "2026-12-09", "123", "01", "true", "release:next"];
    const { front } = fm.parse(fm.compose({ values }, "body"));
    expect(front.values).toEqual(values);
  });

  test("a body with no frontmatter is left intact", () => {
    const { front, body } = fm.parse("# Just markdown\n");
    expect(front).toEqual({});
    expect(body).toBe("# Just markdown\n");
  });

  test("malformed frontmatter is flagged, not thrown", () => {
    const { front } = fm.parse("---\n\tid: [unclosed\n---\nbody");
    expect(front._malformed ?? front.id).toBeDefined();
  });
});

describe("managed blocks", () => {
  const m = blocks.markers("rules");

  test("inserts, then rewrites only its own region", () => {
    const first = blocks.upsert("# My rules\n\nHand written.\n", m, "generated v1");
    expect(first).toContain("Hand written.");
    const second = blocks.upsert(first, m, "generated v2");
    expect(second).toContain("Hand written.");
    expect(second).toContain("generated v2");
    expect(second).not.toContain("generated v1");
  });

  test("reads its own content back", () => {
    const text = blocks.upsert("", m, "line one\nline two");
    expect(blocks.read(text, m)).toBe("line one\nline two");
  });

  test("removal leaves the surrounding file", () => {
    const text = blocks.upsert("before\n", m, "managed");
    const gone = blocks.remove(text, m);
    expect(gone).toContain("before");
    expect(gone).not.toContain("managed");
  });
});

describe("redaction", () => {
  test("replaces the value and keeps the fact of the change", () => {
    const r = redact("key AKIAIOSFODNN7EXAMPLE in config");
    expect(r.text).toBe("key [REDACTED:aws-key] in config");
    expect(r.hits).toContain("aws-key");
  });

  test("catches connection strings with credentials", () => {
    const r = redact("redis://admin:hunter2@10.0.0.4:6379/0");
    expect(r.text).not.toContain("hunter2");
    expect(r.hits).toContain("connection-string");
  });

  test("keeps the key name on an env assignment", () => {
    const r = redact("DATABASE_PASSWORD=sup3rs3cretvalue");
    expect(r.text).toBe("DATABASE_PASSWORD=[REDACTED:env]");
  });

  test("catches github tokens and private key blocks", () => {
    expect(redact("ghp_" + "a".repeat(36)).hits).toContain("github-token");
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIkey\n-----END RSA PRIVATE KEY-----";
    expect(redact(pem).text).toBe("[REDACTED:private-key]");
  });

  test("catches bearer and authorization header values", () => {
    expect(redact("Bearer abcdefghijklmnopqrstuvwxyz.1234567890").text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(redact("Authorization: abcdefghijklmnop").text).toBe("Authorization=[REDACTED:authorization]");
  });

  test("leaves ordinary prose untouched", () => {
    const prose = "We moved sessions to Redis because three pods broke affinity.";
    expect(redact(prose).text).toBe(prose);
  });

  test("redacts GitLab, Azure, Docker, and npmrc credentials", () => {
    const input = [
      `glpat-${"A".repeat(24)}`,
      `azure_pat_${"b".repeat(24)}`,
      `{"auth":"${"YWJjZGVm".repeat(4)}"}`,
      `//registry.npmjs.org/:_authToken=${"c".repeat(24)}`,
      `client_secret=${"d4E/".repeat(8)}`,
    ].join("\n");
    const result = redact(input);
    expect(result.text).not.toContain("glpat-");
    expect(result.text).not.toContain("azure_pat_");
    expect(result.text).not.toContain("YWJjZGVm");
    expect(result.text).not.toContain("c".repeat(24));
    expect(result.text).not.toContain("d4E/");
  });

  test("entropy only ever warns, and ignores git shas", () => {
    expect(entropy("aaaaaaaa")).toBe(0);
    expect(entropy("a1B2c3D4e5F6")).toBeGreaterThan(3);
    expect(sniff("commit 3f8a9c21b4e5d6f7a8b9c0d1e2f3a4b5c6d7e8f9")).toEqual([]);
  });
});

describe("repository details", () => {
  test("extracts sourced routes, env names, Prisma models, and capped diagrams", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-details-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await Bun.write(join(root, "package.json"), JSON.stringify({ name: "api", description: "Demo API", dependencies: { express: "1", passport: "1" } }));
      await Bun.write(join(root, "README.md"), "# API\n\nServes widgets to operators.\n");
      await Bun.write(join(root, ".env.example"), "DATABASE_URL=never-copy-this\nTOKEN=also-secret\n");
      await Bun.write(join(root, "src", "server.ts"), "app.get('/widgets', handler) // TODO paginate\n");
      await Bun.write(join(root, "schema.prisma"), "model User {\n id Int @id\n posts Post[] @relation(fields: [id], references: [id])\n}\nmodel Post {\n id Int @id\n}\n");
      const files = ["package.json", "README.md", ".env.example", "src/server.ts", "schema.prisma"].map((x) => join(root, x));
      const d = await scanDetails(root, files);
      expect(d.project.name.value).toBe("api");
      expect(d.routes[0]).toEqual({ value: "GET /widgets", source: "src/server.ts", inferred: false });
      expect(d.env.map((x) => x.value)).toEqual(["DATABASE_URL", "TOKEN"]);
      expect(d.models.map((x) => x.name)).toEqual(["User", "Post"]);
      expect(erDiagram(d.models)).toContain("User }o--|| Post");
      expect(JSON.stringify(d)).not.toContain("never-copy-this");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("detects ORM models, migrations, schemas, flags, and workspace packages", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-deep-"));
    try {
      const fixtures: Record<string, string> = {
        "models.py": "class User(Base):\n    id = Column(Integer)\n",
        "alembic/versions/002_users.py": "revision = '002'\n",
        "schema.graphql": "type Query { user: User }\n",
        "flags.ts": "const enabled = featureFlags.isEnabled('new-ui')\n",
        "worker.py": "from celery import Celery\napp = Celery('work')\n",
        "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
        "apps/web/package.json": JSON.stringify({ name: "@demo/web", scripts: { build: "vite build" }, dependencies: { "@demo/shared": "workspace:*" } }),
      };
      for (const [name, content] of Object.entries(fixtures)) { await mkdir(join(root, name, ".."), { recursive: true }); await Bun.write(join(root, name), content); }
      const details = await scanDetails(root, Object.keys(fixtures).map((x) => join(root, x)));
      expect(details.models.map((x) => x.name)).toContain("User");
      expect(details.migrations[0]?.tool).toBe("Alembic");
      expect(details.schemas[0]?.value).toBe("schema.graphql");
      expect(details.featureFlags).toHaveLength(1);
      expect(details.jobs.some((x) => x.value === "worker.py")).toBe(true);
      expect(details.services.some((x) => x.value === "Compose service: db")).toBe(true);
      expect(details.packages[0]?.name).toBe("@demo/web");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("resolves reliable router mounts and records ORM keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-mounts-"));
    try {
      const fixtures: Record<string, string> = {
        "src/server.ts": "import orders from './routes/orders'; app.use('/api/orders', orders);",
        "src/routes/orders.ts": "router.get('/:id', handler);",
        "app/main.py": "from app.routers import users\napp.include_router(users.router, prefix='/users')",
        "app/routers/users.py": "@router.get('/{id}')\ndef get_user(): pass",
        "src/ProductController.java": "@RestController\n@RequestMapping(\"/api/products\")\nclass ProductController { @GetMapping(\"/{id}\") void get() {} }",
        "src/fastify.ts": "import users from './users'; server.register(users, { prefix: '/v1/users' });",
        "src/users.ts": "server.get('/me', handler);",
        "schema.prisma": "model User {\n id Int @id\n email String @unique\n orders Order[]\n}\nmodel Order {\n id Int @id\n userId Int\n user User @relation(fields: [userId], references: [id])\n}",
      };
      for (const [name, content] of Object.entries(fixtures)) { await mkdir(join(root, name, ".."), { recursive: true }); await Bun.write(join(root, name), content); }
      const details = await scanDetails(root, Object.keys(fixtures).map((x) => join(root, x)));
      expect(details.routes.map((x) => x.value)).toContain("GET /api/orders/:id");
      expect(details.routes.map((x) => x.value)).toContain("GET /users/{id}");
      expect(details.routes.map((x) => x.value)).toContain("GET /api/products/{id}");
      expect(details.routes.map((x) => x.value)).toContain("GET /v1/users/me");
      expect(details.models.find((x) => x.name === "User")?.fields).toContain("id Int (PK)");
      expect(details.models.find((x) => x.name === "User")?.fields).toContain("email String (unique)");
      expect(details.routeMounts).toHaveLength(3);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("express routers mounted with require or named imports get their prefix", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-express-"));
    try {
      const fixtures: Record<string, string> = {
        "src/app.js": "const express = require('express')\nconst notes = require('./routes/notes')\nconst { router: tags } = require('./routes/tags.js')\nconst app = express()\napp.use('/notes', notes)\napp.use('/tags', auth, tags)\napp.use('/notes', notes)\n",
        "src/routes/notes.js": "const router = require('express').Router()\nrouter.get('/', list)\nrouter.get('/:id', show)\nmodule.exports = router\n",
        "src/routes/tags.js": "const express = require('express')\nconst router = express.Router()\nrouter.get('/', list)\nrouter.post('/', create)\nmodule.exports = { router }\n",
        "src/esm.mjs": "import { router as items } from './routes/items.mjs'\napp.use('/items', items)\n",
        "src/routes/items.mjs": "export const router = Router()\nrouter.get('/:itemId', show)\n",
        "src/loose.js": "app.get('/:slug', page)\n",
      };
      for (const [name, content] of Object.entries(fixtures)) { await mkdir(join(root, name, ".."), { recursive: true }); await Bun.write(join(root, name), content); }
      const details = await scanDetails(root, Object.keys(fixtures).map((x) => join(root, x)));
      const values = details.routes.map((x) => x.value);
      for (const route of ["GET /notes", "GET /notes/:id", "GET /tags", "POST /tags", "GET /items/:itemId", "GET /:slug"]) expect(values).toContain(route);
      // Routes of a mounted router appear only under their mount prefix.
      expect(values).not.toContain("GET /:id");
      expect(values).not.toContain("POST /");
      expect(new Set(values).size).toBe(values.length);
      const files = featureGroups({ details } as unknown as Scan).map((g) => g.file);
      expect(files).toContain("features/notes.md");
      expect(files).toContain("features/tags.md");
      expect(files).toContain("features/items.md");
      expect(files.every((f) => !f.startsWith("features/-"))).toBe(true);
      const root_ = featureGroups({ details } as unknown as Scan).find((g) => g.file === "features/root.md");
      expect(root_?.routes.map((r) => r.value) ?? []).toEqual(["GET /:slug"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("concurrent promotion", () => {
  test("allocates distinct ADR numbers", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-adr-"));
    try {
      const layout = layoutFor(root); await mkdir(layout.bank, { recursive: true });
      await Bun.write(join(layout.bank, "04-decisions.md"), "# Decisions\n");
      const make = (id: string) => ({ ...entries.blank(id), path: "", title: id, body: "## Why\n\nReason.\n" });
      const results = await Promise.all([digests.promote(layout, make("t-one234") as never), digests.promote(layout, make("t-two234") as never)]);
      expect(results.map((x) => x.adr).sort()).toEqual(["ADR-001", "ADR-002"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("prune safety", () => {
  test("keeps a source entry when its digest cannot be written", async () => {
    const root = await mkdtemp(join(tmpdir(), "fieldbook-prune-"));
    try {
      const layout = layoutFor(root);
      await mkdir(layout.hot, { recursive: true });
      await Bun.write(layout.digest, "blocks digest directory creation");
      const e = { ...entries.blank("t-abc234"), path: join(layout.hot, "entry.md"), title: "keep me" };
      await entries.write(e);
      await expect(applyPrune(layout, [e], new Map([[e.path, "digest"]]) as never)).rejects.toThrow();
      expect(await Bun.file(e.path).exists()).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("entry sections", () => {
  const body = [
    "## What changed", "", "Swapped the store.", "",
    "## Why", "", "Three pods broke session affinity.", "",
    "## Decisions", "", "- Chose Redis.", "",
  ].join("\n");

  test("reads a section that is not the first one", () => {
    // The bug this guards: a pattern anchored with ^ and no m flag only
    // ever matches the heading at the very start of the body.
    expect(section(body, "Why")).toBe("Three pods broke session affinity.");
    expect(section(body, "Decisions")).toBe("- Chose Redis.");
  });

  test("a missing section is empty, not a throw", () => {
    expect(section(body, "Dead ends")).toBe("");
  });

  test("template comments never leak into a section", () => {
    const withComment = "## Why\n\n<!-- multi\nline\nprompt -->\n";
    expect(section(withComment, "Why")).toBe("");
  });

  test("enrichment means a real Why", () => {
    expect(isEnriched(body)).toBe(true);
    expect(isEnriched("## Why\n\n<!-- TODO:enrich -->\n")).toBe(false);
    expect(isEnriched("## What changed\n\nstuff\n")).toBe(false);
  });
});

describe("task ids", () => {
  test("are unique across many draws", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newId()));
    expect(ids.size).toBe(2000);
  });

  test("exclude the characters people misread (l, o, 0, 1)", () => {
    for (let i = 0; i < 200; i++) expect(newId()).toMatch(/^t-[a-kmnp-z2-9]{6}$/);
  });
});

describe("commit trailer", () => {
  test("is found anywhere in the message", () => {
    expect(taskFromMessage("feat: thing\n\nFieldbook-Task: t-abc123\n")).toBe("t-abc123");
    expect(taskFromMessage("feat: thing\n\nCo-Authored-By: X\nFieldbook-Task: t-zz9999\n")).toBe("t-zz9999");
  });

  test("is absent when it is absent", () => {
    expect(taskFromMessage("feat: thing")).toBeNull();
    expect(taskFromMessage("mentions Fieldbook-Task inline but not as a trailer")).toBeNull();
  });
});

describe("commit metadata redaction", () => {
  test("removes secrets before a subject becomes entry frontmatter", () => {
    expect(safeCommitText("rotate Authorization: abcdefghijklmnop")).toBe("rotate Authorization=[REDACTED:authorization]");
  });
});

describe("commit style detection", () => {
  test("recognises conventional commits", () => {
    const s = styleOf(["feat: a", "fix(api): b", "chore: c", "feat!: d"]);
    expect(s.conventional).toBe(true);
    expect(s.prefixes[0]?.prefix).toBe("feat");
  });

  test("does not claim a convention that is not there", () => {
    expect(styleOf(["did a thing", "another thing", "more"]).conventional).toBe(false);
  });
});

describe("digest lines", () => {
  test("carry the sha, the title and any promotion pointer", () => {
    const e = { ...blank("t-abc123"), path: "", commits: ["a3f9c21"], title: "Redis session cache", promoted_to: "ADR-014" };
    expect(digestLine(e as never)).toBe("- `a3f9c21` Redis session cache → ADR-014");
  });

  test("mark inferred entries as such", () => {
    const e = { ...blank("t-def456"), path: "", commits: [], title: "something", origin: "inferred" as const };
    expect(digestLine(e as never)).toContain("_(inferred)_");
  });
});

describe("search ranking", () => {
  const index: Index = {
    builtAt: new Date().toISOString(),
    docs: [
      { path: "bank/04-decisions.md", kind: "bank", title: "Decisions", text: "### ADR-001 Redis for session cache\nIn-process rejected." },
      { path: "logs/hot/a.md", kind: "hot", id: "t-a", title: "unrelated", text: "mentions redis once", date: new Date().toISOString() },
      { path: "logs/hot/b.md", kind: "hot", id: "t-b", title: "nothing", text: "about queues" },
    ],
  };

  test("the curated bank outranks a log that merely mentions the term", () => {
    const hits = search(index, "redis session");
    expect(hits[0]?.doc.kind).toBe("bank");
  });

  test("returns nothing for a term nobody used", () => {
    expect(search(index, "kubernetes")).toEqual([]);
  });

  test("excerpts the matching lines", () => {
    const hits = search(index, "redis");
    expect(hits[0]?.lines.length).toBeGreaterThan(0);
  });
});

describe("entry serialization", () => {
  test("orders keys so machine rewrites produce small diffs", () => {
    const text = serializeEntry({ ...blank("t-abc123"), durable: true, title: "x" });
    const keys = text.split("---")[1]!.trim().split("\n").map((l) => l.split(":")[0]);
    expect(keys.indexOf("id")).toBe(0);
    expect(keys.indexOf("commits")).toBeLessThan(keys.indexOf("durable"));
  });

  test("omits closed until it is true", () => {
    expect(serializeEntry(blank("t-abc123"))).not.toContain("closed:");
    expect(serializeEntry({ ...blank("t-abc123"), closed: true })).toContain("closed: true");
  });
});

describe("relative time", () => {
  test("names the real age of a commit", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    expect(relativeTime("2026-12-10T11:59:40Z", now)).toBe("just now");
    expect(relativeTime("2026-12-10T11:59:00Z", now)).toBe("1 minute ago");
    expect(relativeTime("2026-12-10T11:17:00+00:00", now)).toBe("43 minutes ago");
    expect(relativeTime("2026-12-10T15:00:00+05:30", now)).toBe("2 hours ago");
    expect(relativeTime("2026-12-07T12:00:00Z", now)).toBe("3 days ago");
    expect(relativeTime("2026-09-01T12:00:00Z", now)).toBe("3 months ago");
    expect(relativeTime("2024-11-01T12:00:00Z", now)).toBe("2 years ago");
    expect(relativeTime("", now)).toBe("");
  });
});

describe("pyproject.toml", () => {
  test("the TOML subset parser reads tables, strings, arrays and inline tables", () => {
    const doc: Record<string, any> = parseToml([
      "# comment",
      "[project]",
      'name = "csvtool"  # trailing comment',
      "version = '0.2.0'",
      'dependencies = [',
      '  "click>=8",',
      '  "rich",  # pretty output',
      ']',
      "",
      "[project.scripts]",
      'csvtool = "csvtool.cli:main"',
      '"csv-lint" = "csvtool.lint:run"',
      "",
      "[tool.poetry.dependencies]",
      'python = "^3.11"',
      'requests = { version = "^2.31", optional = true }',
      'a.b = "dotted"',
    ].join("\n"));
    expect(doc.project).toMatchObject({ name: "csvtool", version: "0.2.0", dependencies: ["click>=8", "rich"] });
    expect(doc.project.scripts).toEqual({ csvtool: "csvtool.cli:main", "csv-lint": "csvtool.lint:run" });
    expect(doc.tool.poetry.dependencies.requests).toEqual({ version: "^2.31", optional: "true" });
    expect(doc.tool.poetry.dependencies.a).toEqual({ b: "dotted" });
  });

  test("project name and console scripts come from [project] or [tool.poetry]", async () => {
    for (const [toml, source] of ([
      ['[project]\nname = "csvtool"\ndescription = "CSV checks"\ndependencies = ["click>=8"]\n\n[project.scripts]\ncsvtool = "csvtool.cli:main"\n', "pyproject.toml:project"],
      ['[tool.poetry]\nname = "csvtool"\ndescription = "CSV checks"\n\n[tool.poetry.dependencies]\npython = "^3.11"\nclick = "^8"\n\n[tool.poetry.scripts]\ncsvtool = "csvtool.cli:main"\n', "pyproject.toml:tool.poetry"],
    ] as [string, string][])) {
      const root = await mkdtemp(join(tmpdir(), "fieldbook-py-"));
      try {
        await Bun.write(join(root, "pyproject.toml"), toml);
        await Bun.write(join(root, "csvtool", "cli.py"), "def main():\n    pass\n");
        const d = await scanDetails(root, ["pyproject.toml", "csvtool/cli.py"].map((x) => join(root, x)));
        expect(d.project.name).toEqual({ value: "csvtool", source: `${source}.name`, inferred: false });
        expect(d.project.description?.value).toBe("CSV checks");
        expect(d.entrypoints).toEqual([{ value: "csvtool -> csvtool.cli:main", source: `${source}.scripts`, inferred: false }]);
        const python = (await detectStacks(root)).find((s) => s.ecosystem === "python")!;
        expect(python.name).toBe("csvtool");
        expect(python.scripts).toEqual({ csvtool: "csvtool.cli:main" });
        expect(python.deps.map((x) => x.name)).toEqual(["click"]);
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
});

describe("task log file names", () => {
  test("use the commit's own local date, not UTC", () => {
    expect(entries.fileNameFor("t-abc234", "2026-12-10T01:45:00+05:30")).toBe("2026-12-10-t-abc234.md");
    expect(entries.fileNameFor("t-abc234", "2026-12-09T22:10:00-08:00")).toBe("2026-12-09-t-abc234.md");
    const local = new Date(2026, 11, 10, 0, 30);
    expect(entries.fileNameFor("t-abc234", local)).toBe("2026-12-10-t-abc234.md");
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as blocks from "../src/util/blocks.ts";
import * as fm from "../src/util/fm.ts";
import * as entries from "../src/logs/entry.ts";
import { commitInfo } from "../src/util/sh.ts";
import { scanDetails } from "../src/scan/details.ts";
import { storeLayout } from "../src/paths.ts";

const SLOW = 60_000;
const temps: string[] = [];

async function temp(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  temps.push(path);
  return path;
}

afterAll(async () => {
  for (const path of temps) await rm(path, { recursive: true, force: true });
});

describe("R2 task entries", () => {
  test("listHot accepts only trailer-shaped ids and skips markdown directories", async () => {
    const root = await temp("fieldbook-r2-entry-");
    const layout = await storeLayout(root);
    await mkdir(layout.hot, { recursive: true });
    await Bun.write(join(layout.hot, "good.md"), fm.compose({ id: "t-good1", date: "2026-01-01T00:00:00Z" }, "good"));
    await Bun.write(join(layout.hot, "bad.md"), fm.compose({ id: "not-a-task", date: "2026-01-01T00:00:00Z" }, "bad"));
    await mkdir(join(layout.hot, "folder.md"));
    expect((await entries.listHot(layout)).map((entry) => entry.id)).toEqual(["t-good1"]);
  });

  test("openTask ignores far-future entries and adopts only untracked unbranched entries", async () => {
    const root = await temp("fieldbook-r2-open-");
    await Bun.$`git init -q -b main ${root}`;
    const layout = await storeLayout(root);
    await mkdir(layout.hot, { recursive: true });
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 3 * 864e5).toISOString();
    await Bun.write(join(layout.hot, "future.md"), fm.compose({ id: "t-future", date: future }, "future"));
    const tracked = join(layout.hot, "tracked.md");
    await Bun.write(tracked, fm.compose({ id: "t-tracked", date: now }, "tracked"));
    await Bun.$`git -C ${root} add ${tracked}`;
    expect(await entries.openTask(layout, "topic")).toBeNull();
    await Bun.write(join(layout.hot, "untracked.md"), fm.compose({ id: "t-untracked", date: now }, "untracked"));
    expect((await entries.openTask(layout, "topic"))?.id).toBe("t-untracked");
  }, SLOW);
});

describe("R2 managed blocks and frontmatter", () => {
  test("managed blocks reject missing, reversed and duplicate markers", () => {
    const marker = blocks.markers("x");
    for (const text of [marker.begin, marker.end, `${marker.end}\n${marker.begin}`, `${marker.begin}\n${marker.begin}\n${marker.end}`]) {
      expect(() => blocks.has(text, marker)).toThrow();
      expect(() => blocks.upsert(text, marker, "next")).toThrow();
    }
  });

  test("string scalars round-trip through Bun YAML", () => {
    for (const value of ["0x1F", "0o17", ".5", "+.inf", "\tleading", ""]) {
      expect(fm.parse(fm.compose({ value }, "")).front.value).toBe(value);
    }
  });
});

describe("R2 git and scanner input boundaries", () => {
  test("commitInfo cannot confuse message controls with header fields", async () => {
    const root = await temp("fieldbook-r2-git-");
    await Bun.$`git init -q -b main ${root}`;
    await Bun.$`git -C ${root} config user.email test@example.com`;
    await Bun.$`git -C ${root} config user.name Tester`;
    await Bun.write(join(root, "a.txt"), "a\n");
    await Bun.$`git -C ${root} add a.txt`;
    await Bun.$`git -C ${root} commit -qm ${`subject\n\nbody${String.fromCodePoint(0x1e)}x${String.fromCodePoint(0x1f)}y`}`;
    const old = process.cwd();
    process.chdir(root);
    try {
      const info = await commitInfo();
      expect(info?.author).toBe("Tester");
      expect(info?.files).toEqual(["a.txt"]);
      expect(info?.message).not.toMatch(/[\x1e\x1f]/);
    } finally { process.chdir(old); }
  }, SLOW);

  test("scanner drops hostile dependency and route facts and caps prose", async () => {
    const root = await temp("fieldbook-r2-scan-");
    const pkg = join(root, "package.json");
    const source = join(root, "server.ts");
    await Bun.write(pkg, JSON.stringify({ name: "demo", description: `${"word ".repeat(50)}. second sentence`, dependencies: { "auth\n## injected": "1" } }));
    await Bun.write(source, "app.get('/ok path', h)\napp.get('/ok/:id', h)\n");
    const result = await scanDetails(root, [pkg, source]);
    expect(result.security.some((fact) => fact.value.includes("injected"))).toBe(false);
    expect(result.routes.map((fact) => fact.value)).toEqual(["GET /ok/:id"]);
    expect(result.project.description?.value.length).toBeLessThanOrEqual(160);
  });

  test("router declarations scan in one combined pass", async () => {
    const root = await temp("fieldbook-r2-router-");
    const source = join(root, "routes.ts");
    const declarations = Array.from({ length: 40_000 }, () => "var r=Router(").join("\n");
    await Bun.write(source, `${declarations}\nr.get('/last', h)\n`);
    const started = performance.now();
    const result = await scanDetails(root, [source]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.routes.some((fact) => fact.value === "GET /last")).toBe(true);
  }, SLOW);
});

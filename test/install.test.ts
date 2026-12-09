/** installBinary must never write the running binary onto itself. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, installBinary, missing } from "../src/hooks/install.ts";
import { binPath } from "../src/paths.ts";

let home = "";
let prev: string | undefined;
const CONTENT = "#!/bin/sh\necho fake compiled binary\n";

beforeAll(async () => {
  prev = process.env.FIELDBOOK_HOME;
  home = await mkdtemp(join(tmpdir(), "fb-install-"));
  process.env.FIELDBOOK_HOME = home;
  await mkdir(join(home, "bin"), { recursive: true });
});
afterAll(async () => {
  if (prev === undefined) delete process.env.FIELDBOOK_HOME; else process.env.FIELDBOOK_HOME = prev;
  await rm(home, { recursive: true, force: true });
});

describe("installBinary", () => {
  test("self is the installed binary: left intact", async () => {
    await Bun.write(binPath(), CONTENT);
    const r = await installBinary(binPath());
    expect(r).toEqual({ path: binPath(), how: "already installed" });
    expect(await Bun.file(binPath()).text()).toBe(CONTENT);
  });

  test("self reaches the target through a symlink: left intact", async () => {
    await Bun.write(binPath(), CONTENT);
    const link = join(home, "link");
    await symlink(binPath(), link);
    const r = await installBinary(link);
    expect(r?.how).toBe("already installed");
    expect(await Bun.file(binPath()).text()).toBe(CONTENT);
  });

  test("a different compiled binary is copied, with no temp files left", async () => {
    const other = join(home, "other-fieldbook");
    await Bun.write(other, "new binary");
    await Bun.write(binPath(), "old binary");
    const r = await installBinary(other);
    expect(r?.how).toBe("copied the running binary");
    expect(await Bun.file(binPath()).text()).toBe("new binary");
    expect((await readdir(join(home, "bin"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("hook coexistence", () => {
  test("an existing hook can exit early and still runs Fieldbook afterward", async () => {
    const repo = await mkdtemp(join(tmpdir(), "fb-hooks-"));
    try {
      await Bun.$`git init -q ${repo}`;
      const hooks = join(repo, ".git", "hooks");
      await Bun.write(join(hooks, "prepare-commit-msg"), "#!/bin/sh\nprintf rewritten > \"$1\"\nexit 0\n");
      await install(repo);
      const text = await Bun.file(join(hooks, "prepare-commit-msg")).text();
      expect(text.indexOf("exit 0")).toBeLessThan(text.indexOf("BEGIN fieldbook:hook"));
      expect(text).toContain("fieldbook_status=$?");
      expect(await missing(repo)).toEqual([]);
    } finally { await rm(repo, { recursive: true, force: true }); }
  });

  test("installs and diagnoses hooks at core.hooksPath", async () => {
    const repo = await mkdtemp(join(tmpdir(), "fb-husky-"));
    try {
      await Bun.$`git init -q ${repo}`;
      await Bun.$`git -C ${repo} config core.hooksPath .husky`;
      expect((await missing(repo)).map((x) => x.hook)).toEqual(["prepare-commit-msg", "post-commit"]);
      await install(repo);
      expect(await Bun.file(join(repo, ".husky", "post-commit")).exists()).toBe(true);
      expect(await missing(repo)).toEqual([]);
    } finally { await rm(repo, { recursive: true, force: true }); }
  });
});

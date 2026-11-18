/** installBinary must never write the running binary onto itself. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installBinary } from "../src/hooks/install.ts";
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

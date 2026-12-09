/** The enrichment queue.
 *
 *  Derived, never stored. An entry needs a narrative if its `## Why` is
 *  empty or still carries a TODO marker, and that is knowable by reading
 *  the entry. A separate queue file would be a second source of truth,
 *  would conflict on every merge, and would dirty the working tree after
 *  every commit, which is exactly the friction that gets hooks deleted. */
import { relative } from "node:path";
import type { Layout } from "../paths.ts";
import * as entryMod from "./entry.ts";
import { isEnriched } from "./digest.ts";

export type PendingItem = {
  id: string;
  file: string;
  reason: "no-entry" | "unenriched";
  branch: string;
  subject: string;
  commits: string[];
  origin: entryMod.Origin;
};

export type BankPendingItem = { id: string; file: string; reason: "bank-narrative"; branch: string; subject: string; commits: string[]; origin: entryMod.Origin };

export async function read(layout: Layout): Promise<(PendingItem | BankPendingItem)[]> {
  const out: (PendingItem | BankPendingItem)[] = [];
  for (const e of await entryMod.listHot(layout)) {
    if (isEnriched(e.body)) continue;
    out.push({
      id: e.id,
      file: relative(layout.root, e.path),
      reason: e.origin === "inferred" ? "no-entry" : "unenriched",
      branch: e.branch,
      subject: e.title,
      commits: e.commits,
      origin: e.origin,
    });
  }
  const bankFiles = await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: layout.bank })).catch(() => [] as string[]);
  for (const name of bankFiles.sort()) {
    const path = `${layout.bank}/${name}`;
    const file = Bun.file(path);
    if (!(await file.exists())) continue;
    const count = (await file.text()).split("<!-- TODO:enrich -->").length - 1;
    if (count) out.push({ id: `bank:${name}`, file: `${layout.storePath}/bank/${name}`, reason: "bank-narrative", branch: "", subject: `${count} narrative section${count === 1 ? "" : "s"}`, commits: [], origin: "inferred" });
  }
  return out;
}

/** Remove a legacy queue file left by an earlier version. */
export async function dropLegacyFile(layout: Layout): Promise<boolean> {
  const f = Bun.file(layout.pending);
  if (!(await f.exists())) return false;
  const { unlink } = await import("node:fs/promises");
  await unlink(layout.pending).catch(() => {});
  return true;
}

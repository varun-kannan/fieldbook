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

export async function read(layout: Layout): Promise<PendingItem[]> {
  const out: PendingItem[] = [];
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

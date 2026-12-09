/** fieldbook sync: rescan the code, refresh generated blocks, reinject rules.
 *  Everything outside a managed block is left exactly as it was. */
import { requireLayout } from "../paths.ts";
import { load, render as renderConfig } from "../config.ts";
import * as scan from "../scan/index.ts";
import * as miner from "../git/mine.ts";
import * as bank from "../bank/write.ts";
import * as rules from "../rules/inject.ts";
import * as indexer from "../indexer.ts";
import { basename } from "node:path";
import { heading, ok, step, table, c, say } from "../util/term.ts";
import { atomicWrite, withLock } from "../util/fs.ts";
import { repairCorruptedShas } from "../logs/entry.ts";

export async function sync(argv: string[]): Promise<number> {
  const allTools = argv.includes("--all-tools");
  const layout = await requireLayout();
  return withLock(layout.store, () => syncLocked(argv, layout));
}

async function syncLocked(argv: string[], layout: Awaited<ReturnType<typeof requireLayout>>): Promise<number> {
  const allTools = argv.includes("--all-tools");
  const cfg = await load(layout);
  const repaired = await repairCorruptedShas(layout);
  if (repaired) ok(`Repaired ${repaired} corrupted short commit id${repaired === 1 ? "" : "s"}`);

  heading(`fieldbook sync: ${basename(layout.root)}`);

  step("Rescanning...");
  const s = await scan.run(layout.root, cfg);
  const mined = await miner.mine(layout.root, 3);
  ok(`${s.fileCount} files, ${s.graph.modules.length} modules`);

  step("Refreshing the bank...");
  const written = await bank.writeBank(layout, s, mined, bank.EMPTY_INTERVIEW, basename(layout.root));
  ok(`${written.length} files, generated blocks only`);

  step("Reinjecting rules...");
  const detected = allTools ? rules.TARGETS : await rules.detect(layout.root);
  const injected = await rules.inject(layout.root, detected);
  cfg.rules.targets = detected.map((t) => t.file);
  await atomicWrite(layout.config, renderConfig(cfg));
  table(injected.map((r) => [r.file, r.action === "skipped" ? c.yellow("skipped") : c.green(r.action)]));

  step("Rebuilding the index...");
  const idx = await indexer.build(layout);
  await indexer.save(layout, idx);
  ok(`${idx.docs.length} documents indexed`);

  say("");
  say(c.gray("Hand-written sections were not touched. Only generated blocks were rewritten."));
  return 0;
}

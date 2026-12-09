/** fieldbook sync: rescan the code, refresh generated blocks, reinject rules.
 *  Everything outside a managed block is left exactly as it was. Only
 *  sections whose recorded sources changed (or whose generated block was
 *  edited) are regenerated; `--full` regenerates all of them. */
import { findRoot, storeLayout, type Layout } from "../paths.ts";
import { migrateStore, ensureGitignore } from "../store.ts";
import { load, render as renderConfig, type Config } from "../config.ts";
import * as scan from "../scan/index.ts";
import * as miner from "../git/mine.ts";
import * as bank from "../bank/write.ts";
import * as rules from "../rules/inject.ts";
import * as hooks from "../hooks/install.ts";
import * as indexer from "../indexer.ts";
import * as sources from "../sources.ts";
import { basename } from "node:path";
import { heading, ok, step, table, c, say, die } from "../util/term.ts";
import { atomicWrite, withLock } from "../util/fs.ts";
import { repairCorruptedShas } from "../logs/entry.ts";

export async function sync(argv: string[]): Promise<number> {
  const root = await findRoot();
  if (!root) die("Not inside a git repository. fieldbook stores its memory alongside your code.");
  const layout = await storeLayout(root);
  const moved = await migrateStore(root, layout);
  if (moved) say(moved);
  if (!(await Bun.file(layout.config).exists())) die(`No fieldbook store at ${layout.storePath}/. Run \`fieldbook init\` in ${root}.`);
  return withLock(layout.store, () => syncLocked(argv, layout));
}

async function syncLocked(argv: string[], layout: Layout): Promise<number> {
  const allTools = argv.includes("--all-tools");
  const cfg = await load(layout);
  const repaired = await repairCorruptedShas(layout);
  if (repaired) ok(`Repaired ${repaired} corrupted short commit id${repaired === 1 ? "" : "s"}`);

  heading(`fieldbook sync: ${basename(layout.root)}`);

  // Repository-side files come first: hooks under a core.hooksPath inside
  // the repository are part of the scanned tree, so writing them after the
  // scan would leave the bank stale the moment sync finished.
  step("Reinjecting rules...");
  const sel = await rules.select(layout.root, { allTools, saved: cfg.rules.requested, savedMode: cfg.rules.mode });
  const injected = await rules.inject(layout.root, sel.targets, layout.storePath, sel.agents, sel.mode);
  cfg.rules.targets = rules.selectedFiles(sel);
  cfg.rules.requested = sel.requested ?? [];
  cfg.rules.mode = sel.mode;
  await atomicWrite(layout.config, renderConfig(cfg));
  table(injected.map((r) => [r.file, r.action === "skipped" ? c.yellow("skipped") : c.green(r.action)]));
  // Hooks that exist are pointed at this store; hooks someone removed
  // stay removed.
  await hooks.install(layout.root, layout.storePath, { existingOnly: true });
  await ensureGitignore(layout.root, layout.storePath);

  step("Rescanning and refreshing the bank...");
  const r = await refreshBank(layout, cfg, { full: argv.includes("--full") });
  ok(`${r.fileCount} files scanned, ${r.modules} modules`);
  ok(`${r.written} files written, generated blocks only; ${r.stale} of ${r.total} sections were stale`);

  step("Rebuilding the index...");
  const idx = await indexer.build(layout);
  await indexer.save(layout, idx);
  ok(`${idx.docs.length} documents indexed`);

  say("");
  say(c.gray("Hand-written sections were not touched. Only generated blocks were rewritten."));
  return 0;
}

/** Rescan and regenerate the sections whose sources changed (all of
 *  them with `full`), then record what they were built from. */
export async function refreshBank(layout: Layout, cfg: Config, opts: { full?: boolean } = {}) {
  const s = await scan.run(layout.root, cfg, layout.storePath);
  const mined = await miner.mine(layout.root, 3, layout.storePath);
  const before = await sources.read(layout);
  const after = await sources.build(layout, s);
  const stale = (await sources.staleWithReasons(layout, before, after)).map((x) => x.section);
  const written = await bank.writeBank(layout, s, mined, bank.EMPTY_INTERVIEW, basename(layout.root), { only: opts.full ? undefined : new Set(stale), rulesMode: cfg.rules.mode });
  await sources.save(layout, await sources.recordOutputs(layout, after));
  return { fileCount: s.fileCount, modules: s.graph.modules.length, written: written.length, stale: stale.length, total: Object.keys(after.sections).length };
}

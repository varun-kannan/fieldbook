/** fieldbook sync: rescan the code, refresh generated blocks, reinject rules.
 *  Everything outside a managed block is left exactly as it was. Only
 *  sections whose recorded sources changed (or whose generated block was
 *  edited) are regenerated; `--full` regenerates all of them. */
import { findRoot, storeLayout, type Layout } from "../paths.ts";
import { migrateStore, ensureGitignore } from "../store.ts";
import { loadChecked, render as renderConfig, type Config } from "../config.ts";
import * as scan from "../scan/index.ts";
import * as miner from "../git/mine.ts";
import * as bank from "../bank/write.ts";
import * as rules from "../rules/inject.ts";
import * as hooks from "../hooks/install.ts";
import * as indexer from "../indexer.ts";
import * as sources from "../sources.ts";
import { basename } from "node:path";
import { heading, ok, step, table, c, say, die, warn } from "../util/term.ts";
import { atomicWrite, withLock } from "../util/fs.ts";
import { repairCorruptedShas } from "../logs/entry.ts";
import { recordQueued } from "../hooks/run.ts";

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
  const { cfg, error } = await loadChecked(layout);
  // A config that does not parse is the user's, mid-edit or mistyped.
  // Rewriting it from defaults would erase every setting and comment in it.
  if (error) warn(`${error} This run uses the defaults and leaves ${layout.storePath}/config.yml as it is; fix it and run sync again.`);
  const queued = await recordQueued(layout);
  if (queued) ok(`Recorded ${queued} commit${queued === 1 ? "" : "s"} queued while the store was busy`);
  const repaired = await repairCorruptedShas(layout);
  if (repaired) ok(`Repaired ${repaired} corrupted short commit id${repaired === 1 ? "" : "s"}`);

  heading(`fieldbook sync: ${basename(layout.root)}`);

  // Repository-side files come first: hooks under a core.hooksPath inside
  // the repository are part of the scanned tree, so writing them after the
  // scan would leave the bank stale the moment sync finished.
  step("Reinjecting rules...");
  const sel = await rules.select(layout.root, { allTools, saved: cfg.rules.requested, savedMode: cfg.rules.mode });
  if (sel.ignored.length) warn(`Ignoring unknown rules target${sel.ignored.length === 1 ? "" : "s"} in config.yml: ${sel.ignored.join(", ")}.`);
  const injected = await rules.inject(layout.root, sel.targets, layout.storePath, sel.agents, sel.mode);
  const before = JSON.stringify(cfg.rules);
  cfg.rules.targets = rules.selectedFiles(sel);
  if (!sel.ignored.length) cfg.rules.requested = sel.requested ?? [];
  cfg.rules.mode = sel.mode;
  // Rendering drops hand-written comments, so the file is only rewritten
  // when a value it records has changed.
  if (!error && JSON.stringify(cfg.rules) !== before) await atomicWrite(layout.config, renderConfig(cfg));
  table(injected.map((r) => [r.file, r.action === "skipped" ? c.yellow(`skipped${r.note ? `: ${r.note}` : ""}`) : c.green(r.action)]));
  // Hooks that exist are pointed at this store; hooks someone removed
  // stay removed.
  const hookResults = await hooks.install(layout.root, layout.storePath, { existingOnly: true });
  for (const reason of new Set(hookResults.map((h) => h.reason).filter(Boolean))) warn(`Hooks were not installed because the ${reason}.`);
  for (const message of new Set(hookResults.map((h) => h.warning).filter(Boolean))) warn(message!);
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

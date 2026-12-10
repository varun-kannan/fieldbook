/** fieldbook init: interview, scan, confirm, write.
 *
 *  The confirmation gate is the deliberate stop in an otherwise automatic
 *  pipeline. It is what keeps the tool honest about the difference
 *  between what it inferred from your code and what you actually told it. */
import { basename, join, relative } from "node:path";
import { mkdir } from "node:fs/promises";
import { findRoot, binPath, storeLayout, type Layout } from "../paths.ts";
import { migrateStore, ensureGitignore } from "../store.ts";
import { DEFAULTS, render as renderConfig, type Config } from "../config.ts";
import * as scan from "../scan/index.ts";
import * as miner from "../git/mine.ts";
import * as bank from "../bank/write.ts";
import * as rules from "../rules/inject.ts";
import * as hooks from "../hooks/install.ts";
import * as indexer from "../indexer.ts";
import * as entryMod from "../logs/entry.ts";
import * as sources from "../sources.ts";
import { ask, confirm, heading, ok, say, step, table, warn, die, c, isTTY, closePrompt } from "../util/term.ts";
import { atomicWrite } from "../util/fs.ts";
import { sync, refreshBank } from "./sync.ts";

export async function init(argv: string[]): Promise<number> {
  const force = argv.includes("--force");
  const yes = argv.includes("--yes") || argv.includes("-y");
  const allTools = argv.includes("--all-tools");

  const root = await findRoot();
  if (!root) die("Not inside a git repository. Run `git init` first, or cd into your project.");
  const layout = await storeLayout(root);
  const moved = await migrateStore(root, layout);
  if (moved) say(moved);

  if ((await Bun.file(layout.config).exists()) && !force) {
    say("An existing Fieldbook store was found; migrating it with sync while preserving text outside managed blocks.");
    const result = await sync(argv);
    // A teammate's clone has the store but none of its hooks; sync only
    // refreshes hooks that are already there.
    await hooks.installBinary();
    const hookResults = await hooks.install(root, layout.storePath);
    for (const reason of new Set(hookResults.map((h) => h.reason).filter(Boolean))) warn(`Hooks were not installed because the ${reason}.`);
    for (const message of new Set(hookResults.map((h) => h.warning).filter(Boolean))) warn(message!);
    return result;
  }

  const projectName = basename(root);
  heading(`fieldbook init: ${projectName}`);

  // ---- 1. scan first, so the interview can be sized and informed -----
  step("Scanning the repository...");
  const cfg: Config = structuredClone(DEFAULTS);
  // Resolved before anything is written, so a bad FIELDBOOK_RULES stops
  // init cleanly, and the memory index can say what the rules import.
  cfg.rules.mode = rules.rulesMode();
  const s = await scan.run(root, cfg, layout.storePath);
  const size = scan.sizeOf(s);
  ok(`${s.fileCount} files, ${s.graph.modules.length} modules, ${Object.keys(s.graph.languages).length} languages`);

  step("Mining git history...");
  const mined = await miner.mine(root, 3, layout.storePath);
  ok(mined.commits ? `${mined.commits} commits in the last 90 days, ${mined.authors.length} authors` : "No commit history yet");

  // ---- 2. interview ------------------------------------------------
  const iv = yes || !isTTY() ? bank.EMPTY_INTERVIEW : await interview(size, s);

  // ---- 3. draft + confirmation gate --------------------------------
  heading("What fieldbook inferred");
  summarize(s, mined);

  if (!yes && isTTY()) {
    const good = await confirm("\nIs this right?", true);
    if (!good) {
      say("");
      warn("Nothing has been written. Correct the bank after init by editing");
      warn(`\`${layout.storePath}/bank/*.md\` outside the generated blocks, then run \`fieldbook sync\`.`);
      const proceed = await confirm("Write the store anyway so you can edit it?", true);
      if (!proceed) { closePrompt(); return 1; }
    }
  }

  // ---- 4. write ----------------------------------------------------
  step("Writing the store...");
  await mkdir(layout.hot, { recursive: true });
  await mkdir(layout.digest, { recursive: true });
  await atomicWrite(layout.config, renderConfig(cfg));
  await atomicWrite(join(layout.hot, ".gitkeep"), "");
  await atomicWrite(join(layout.digest, ".gitkeep"), "");
  const written = await bank.writeBank(layout, s, mined, iv, projectName, { seed: true, rulesMode: cfg.rules.mode });
  await sources.save(layout, await sources.recordOutputs(layout, await sources.build(layout, s)));
  ok(`${written.length} bank files written`);

  // ---- 5. rules ----------------------------------------------------
  const sel = await rules.select(root, { allTools });
  const injected = await rules.inject(root, sel.targets, layout.storePath, sel.agents, sel.mode);
  cfg.rules.targets = rules.selectedFiles(sel);
  cfg.rules.requested = sel.requested ?? [];
  await atomicWrite(layout.config, renderConfig(cfg));

  heading("Rules");
  table(injected.map((r) => [r.file, r.action === "skipped" ? c.yellow(`skipped: ${r.note ?? ""}`) : c.green(r.action)]));
  if (!sel.requested && sel.targets.length === 0) say(c.gray("  No other agent tools detected. Use --all-tools to write every stub anyway."));

  // ---- 6. hooks ----------------------------------------------------
  const bin = await hooks.installBinary();
  const hookResults = await hooks.install(root, layout.storePath);
  heading("Hooks");
  table(hookResults.map((h) => [h.hook, h.action === "skipped" ? c.yellow(`skipped: ${h.reason ?? `${h.path} is not a file, or ${hooks.ORIGINALS}/${h.hook} already exists`}`) : c.green(h.action)]));
  for (const reason of new Set(hookResults.map((h) => h.reason).filter(Boolean))) warn(`Hooks were not installed because the ${reason}.`);
  for (const message of new Set(hookResults.map((h) => h.warning).filter(Boolean))) warn(message!);
  if (bin) say(c.gray(`  binary: ${bin.path} (${bin.how})`));
  else warn(`Could not install a binary at ${binPath()}. Hooks will fall back to PATH, and do nothing if fieldbook is not there.`);

  // ---- 7. gitignore + index ---------------------------------------
  await ensureGitignore(root, layout.storePath);
  // Rules files and .gitignore are not scanned, but hooks under a
  // core.hooksPath inside the repository are; refresh whatever counted
  // them so the bank starts fresh.
  await refreshBank(layout, cfg);
  await indexer.save(layout, await indexer.build(layout));

  // ---- 8. what is missing -----------------------------------------
  const todos = await countTodos(layout);
  heading("Done");
  table([
    ["store", relative(process.cwd(), layout.store) || layout.store],
    ["bank", `${written.length} files`],
    ["rules", injected.filter((r) => r.action !== "skipped").map((r) => r.file).join(", ")],
    ["hooks", hookResults.map((h) => h.hook).join(", ")],
  ]);

  say("");
  if (todos > 0) {
    say(`${c.yellow("!")} ${todos} sections still need narrative. They are marked ${c.gray("<!-- TODO:enrich -->")}.`);
    say(`  An agent session will fill them in, or edit them by hand. The stack,`);
    say(`  module map and conventions above them are already exact.`);
  }
  say(`${c.cyan("›")} Next: commit ${c.bold(`${layout.storePath}/`)} if you want the memory shared with your team.`);
  say(`  Then make a change and run ${c.bold("fieldbook log --new")} to write your first entry.`);
  closePrompt();
  return 0;
}

/** Five questions on a small repo, more on a large one. Every one is
 *  skippable: a question people cannot skip is a question people answer
 *  badly. */
async function interview(size: "small" | "large", s: scan.Scan): Promise<bank.Interview> {
  heading("Interview");
  say(c.gray("This is the part no scanner can do. Everything here is optional;"));
  say(c.gray("press Enter to skip any question. It takes about two minutes."));

  const iv = { ...bank.EMPTY_INTERVIEW };
  iv.what = await ask("What is this project?", "Two sentences. What it does, and for what.");
  iv.who = await ask("Who uses it?", "Internal service, public API, CLI, library, a specific team.");
  iv.breaks = await ask("What does a newcomer break first?", "The thing you always end up explaining.");
  iv.strange = await ask("What here is deliberately strange?", "Something that looks wrong and is not. Include the reason.");
  iv.dontTouch = await ask("What should nobody touch without asking?", "The highest-value answer in this interview. An agent will read it before every change.");

  if (size === "large") {
    const top = s.graph.modules.slice(0, 5).map((m) => m.name).join(", ");
    iv.services = await ask("What are the main services or packages, and what does each own?", top ? `Detected: ${top}` : undefined);
    iv.boundaries = await ask("What crosses the boundaries between them?", "Events, shared database, HTTP, a queue. And what must never cross.");
    iv.deploy = await ask("How does this get deployed, and what breaks in production?", "Pods, lambdas, a single box. Anything with a deployment-shaped failure mode.");
  }
  return iv;
}

function summarize(s: scan.Scan, mined: miner.Mined) {
  const langs = Object.entries(s.graph.languages).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const rows: [string, string][] = [];
  if (s.stacks.length) rows.push(["stack", s.stacks.map((x) => `${x.ecosystem}${x.runtimeVersion ? ` ${x.runtimeVersion}` : ""}`).join(", ")]);
  if (langs.length) rows.push(["languages", langs.map(([l, n]) => `${l} (${n})`).join(", ")]);
  if (s.graph.modules.length) rows.push(["modules", s.graph.modules.slice(0, 8).map((m) => `${m.name}`).join(", ")]);
  if (s.graph.entrypoints.length) rows.push(["entry points", s.graph.entrypoints.slice(0, 5).join(", ")]);
  if (s.conventions.length) rows.push(["conventions", s.conventions.map((x) => x.tool).join(", ")]);
  if (s.workspaces.length) rows.push(["workspaces", s.workspaces.join(", ")]);
  if (mined.churn.length) rows.push(["most churn", mined.churn.slice(0, 4).map((x) => `${x.path} (${x.commits})`).join(", ")]);
  if (mined.owners.length) rows.push(["owners", mined.owners.slice(0, 3).map((o) => `${o.path}: ${o.author}`).join(", ")]);
  if (mined.messageStyle.conventional) rows.push(["commits", "conventional commits"]);
  if (s.graph.envVars.length) rows.push(["env vars", `${s.graph.envVars.length} referenced`]);
  table(rows);
}

async function countTodos(layout: Layout): Promise<number> {
  let n = 0;
  for (const f of bank.FILES) {
    const p = join(layout.bank, f);
    if (!(await Bun.file(p).exists())) continue;
    n += (await Bun.file(p).text()).split("<!-- TODO:enrich -->").length - 1;
  }
  return n;
}

export { entryMod };

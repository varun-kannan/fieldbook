/** fieldbook doctor: find drift, and offer to repair it.
 *
 *  Every file-based tool needs this or support becomes hand-editing YAML
 *  over someone's shoulder. */
import { relative, join } from "node:path";
import { lstat, readdir, rm } from "node:fs/promises";
import { requireLayout, binPath, findRoot, storeLayout, layoutFor, validateStore, requestedStore, type Layout } from "../paths.ts";
import { loadChecked } from "../config.ts";
import * as entryMod from "../logs/entry.ts";
import * as pendingMod from "../logs/pending.ts";
import * as rules from "../rules/inject.ts";
import * as hooks from "../hooks/install.ts";
import * as indexer from "../indexer.ts";
import * as blocks from "../util/blocks.ts";
import * as fm from "../util/fm.ts";
import { FILES, WHOLE_FILES } from "../bank/write.ts";
import * as scan from "../scan/index.ts";
import * as sources from "../sources.ts";
import { ensureGitignore } from "../store.ts";
import { redact } from "../redact.ts";
import { commitExists, git, hasCommits, historyIncomplete } from "../util/sh.ts";
import { foreignLocks, readInRepo, withLock } from "../util/fs.ts";
import { heading, say, ok, warn, c, confirm, isTTY, closePrompt } from "../util/term.ts";
import { inline } from "../util/text.ts";

type Finding = { level: "error" | "warn" | "info"; msg: string; fix?: () => Promise<string> };

/** Repairs that touch an entry. Each one runs after the prompt, which
 *  can sit unanswered while a commit lands or someone edits the file, so
 *  it reads the entry again (under the store lock the caller holds) and
 *  changes only its own field. */
export const repair = {
  date: (path: string) => async (): Promise<string> => {
    const fresh = await entryMod.read(path);
    if (!fresh) return `left ${inline(path)} unchanged`;
    if (fresh.date && !Number.isNaN(Date.parse(fresh.date))) return `${fresh.id} already has a date`;
    fresh.date = new Date().toISOString();
    await entryMod.write(fresh);
    return `dated ${fresh.id}`;
  },
  redact: (path: string, entropyWarning: boolean) => async (): Promise<string> => {
    const fresh = await entryMod.read(path);
    if (!fresh) return `left ${inline(path)} unchanged`;
    const r = redact(fresh.body, { entropyWarning });
    if (!r.hits.length) return `${fresh.id} no longer needs redaction`;
    fresh.body = r.text;
    await entryMod.write(fresh);
    return `redacted ${fresh.id}`;
  },
  redactFront: (path: string) => async (): Promise<string> => {
    const fresh = await entryMod.read(path);
    if (!fresh) return `left ${inline(path)} unchanged`;
    if (!redactFront(fresh).length) return `${fresh.id} frontmatter no longer needs redaction`;
    await entryMod.write(fresh);
    return `redacted the frontmatter of ${fresh.id}`;
  },
  unlink: (path: string, sha: string) => async (): Promise<string> => {
    const fresh = await entryMod.read(path);
    if (!fresh) return `left ${sha} unchanged`;
    fresh.commits = fresh.commits.filter((s) => s !== sha);
    await entryMod.write(fresh);
    return `unlinked ${sha} from ${fresh.id}`;
  },
};

/** Redacts an entry's frontmatter strings in place and returns the
 *  pattern names it hit. Titles and unknown keys are typed by people, and
 *  an entry written by an older release or by hand never went through
 *  the redactor. */
export function redactFront(e: entryMod.Entry): string[] {
  const hits = new Set<string>();
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") {
      const r = redact(value, { entropyWarning: false });
      for (const hit of r.hits) hits.add(hit);
      return r.text;
    }
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
    return value;
  };
  e.title = clean(e.title) as string;
  e.branch = clean(e.branch) as string;
  e.author = clean(e.author) as string;
  e.promoted_to = clean(e.promoted_to) as string;
  e.tags = clean(e.tags) as string[];
  e.files = clean(e.files) as string[];
  if (e.extra) e.extra = clean(e.extra) as fm.Front;
  return [...hits];
}

/** Bumped when a field in `doctor --json` is renamed or removed. */
export const JSON_SCHEMA = 1;

/** `doctor --json` prints JSON whatever goes wrong: a bad --targets or
 *  --rules value, a store holding a symlink, anything thrown. */
export async function doctor(argv: string[]): Promise<number> {
  if (!argv.includes("--json")) return check(argv);
  try { return await check(argv); } catch (error) {
    let initialized = false;
    try {
      const root = await findRoot();
      initialized = root !== null && (await Bun.file(layoutFor(root, await validateStore(root, requestedStore())).config).exists());
    } catch { /* not knowable */ }
    say(JSON.stringify({ schema: JSON_SCHEMA, initialized, error: error instanceof Error ? error.message : String(error) }, null, 2));
    return 1;
  }
}

async function check(argv: string[]): Promise<number> {
  const wantFix = argv.includes("--fix");
  const json = argv.includes("--json");
  let layout: Layout;
  if (json) {
    // A caller probing a repository before init gets JSON, not a prose error.
    const root = await findRoot();
    if (!root) { say(JSON.stringify({ schema: JSON_SCHEMA, initialized: false, error: "not inside a git repository" }, null, 2)); return 1; }
    layout = await storeLayout(root);
    if (!(await Bun.file(layout.config).exists())) {
      say(JSON.stringify({ schema: JSON_SCHEMA, initialized: false, root, store: layout.storePath }, null, 2));
      return 1;
    }
  } else {
    layout = await requireLayout();
  }
  const { cfg, error: configError } = await loadChecked(layout);
  const sel = await rules.select(layout.root, { saved: cfg.rules.requested, savedMode: cfg.rules.mode });
  // A target the injector skipped (a link on the way, a broken block) was
  // not restored, and saying so would hide why it is still missing.
  const reinject = async (file: string, what: string) => {
    const result = (await rules.inject(layout.root, sel.targets, layout.storePath, sel.agents, sel.mode)).find((r) => r.file === file);
    if (result?.action === "skipped") throw new Error(`${file} was skipped: ${result.note ?? "not writable"}`);
    return what;
  };
  const findings: Finding[] = [];
  const blockProblems = (file: string, text: string) => {
    for (const problem of blocks.problems(text)) findings.push({ level: "error", msg: `${file} has a malformed managed block: ${problem}. Fix the markers by hand; sync leaves this file alone until then.` });
  };

  if (!json) heading("fieldbook doctor");

  // --- lock files ------------------------------------------------
  for (const path of await foreignLocks(layout.store)) {
    const rel = relative(layout.root, path);
    findings.push({
      level: "warn", msg: `${rel} is not a regular file or is tracked by git, so no fieldbook process holds it; it probably arrived with a commit. Remove it and stop committing it.`,
      fix: async () => { await rm(path, { recursive: true, force: true }); return `removed ${rel}`; },
    });
  }

  // --- config ----------------------------------------------------
  if (configError) findings.push({ level: "error", msg: `${configError} Commands use the defaults until it is fixed; sync will not rewrite it and prune will not run.` });
  if (sel.ignored.length) findings.push({ level: "warn", msg: `config.yml names unknown rules target${sel.ignored.length === 1 ? "" : "s"} ${sel.ignored.join(", ")}, which ${sel.ignored.length === 1 ? "is" : "are"} ignored.` });

  // --- bank ------------------------------------------------------
  for (const f of WHOLE_FILES) {
    const info = await lstat(join(layout.bank, f)).catch(() => null);
    if (info && !info.isFile()) findings.push({ level: "error", msg: `${f} is not a regular file (a directory or link probably arrived with a commit), so sync cannot write that bank output. Remove it and run \`fieldbook sync\`.` });
  }
  for (const f of FILES) {
    const p = join(layout.bank, f);
    const info = await lstat(p).catch(() => null);
    if (info?.isDirectory()) { findings.push({ level: "error", msg: `${f} is a directory, so sync cannot write that bank output. Remove it and run \`fieldbook sync\`.` }); continue; }
    if (!(await Bun.file(p).exists())) { findings.push({ level: "error", msg: `Missing bank file ${f}. Run \`fieldbook sync\`.` }); continue; }
    const text = await Bun.file(p).text();
    blockProblems(f, text);
    const todos = text.split("<!-- TODO:enrich -->").length - 1;
    if (todos) findings.push({ level: "info", msg: `${f} has ${todos} section${todos === 1 ? "" : "s"} still needing narrative.` });
  }

  // --- entries ---------------------------------------------------
  try {
    for (const item of await readdir(layout.hot, { withFileTypes: true })) {
      if (!item.name.endsWith(".md")) continue;
      const path = join(layout.hot, item.name);
      const rel = relative(layout.root, path);
      if (item.isDirectory()) { findings.push({ level: "warn", msg: `${rel} is a directory and is ignored.` }); continue; }
      if (!item.isFile()) continue;
      const id = fm.str(fm.parse(await Bun.file(path).text()).front, "id");
      if (!entryMod.TASK_ID.test(id)) findings.push({ level: "error", msg: `${rel} has invalid task id ${id || "(missing)"}.` });
    }
  } catch { /* absent hot directory has no entries */ }
  const entries = await entryMod.listHot(layout);
  const byId = new Map<string, string[]>();
  for (const entry of entries) (byId.get(entry.id) ?? (byId.set(entry.id, []), byId.get(entry.id)!)).push(relative(layout.root, entry.path));
  for (const [id, paths] of byId) if (paths.length > 1) findings.push({ level: "error", msg: `Duplicate task id ${id} appears in ${paths.join(", ")}. Prune will not run until each entry has a unique id.` });
  const hasHistory = await hasCommits();
  const incomplete = await historyIncomplete(layout.root);
  let orphans = 0;
  for (const e of entries) {
    const rel = relative(layout.root, e.path);
    if (!e.id) { findings.push({ level: "error", msg: `${rel} has no id in its frontmatter.` }); continue; }
    if (e.durableRaw !== undefined) {
      findings.push({ level: "warn", msg: `${rel} has durable: ${JSON.stringify(e.durableRaw)}, which is neither true nor false, so prune leaves it hot. Set it to true or false.` });
    }
    if (!e.date || Number.isNaN(Date.parse(e.date))) {
      findings.push({
        level: "warn", msg: `${rel} has no usable date, so it will never expire.`,
        fix: repair.date(e.path),
      });
    }
    if (hasHistory) {
      for (const sha of e.commits) {
        if (!(await commitExists(sha))) {
          orphans += 1;
          findings.push({
            level: "warn", msg: `${rel} references ${sha}, which is not in this repository. A rebase or a force-push usually explains it.`,
            ...(incomplete ? {} : { fix: repair.unlink(e.path, sha) }),
          });
        }
      }
    }
    // Redaction runs again over existing logs, so a pattern added after
    // an entry was written still catches it.
    if (cfg.redaction.enabled) {
      const r = redact(e.body, { entropyWarning: cfg.redaction.entropy_warning });
      if (r.hits.length) {
        findings.push({
          level: "error", msg: `${rel} contains ${r.hits.join(", ")}.`,
          fix: repair.redact(e.path, cfg.redaction.entropy_warning),
        });
      }
      const frontHits = redactFront(structuredClone(e));
      if (frontHits.length) {
        findings.push({
          level: "error", msg: `${rel} frontmatter contains ${frontHits.join(", ")}.`,
          fix: repair.redactFront(e.path),
        });
      }
      for (const s of r.suspicious.slice(0, 2)) {
        findings.push({ level: "info", msg: `${rel} contains a high-entropy string worth a glance: ${s.slice(0, 24)}...` });
      }
    }
  }

  const open = entries.filter((e) => e.commits.length === 0);
  if (open.length > 3) findings.push({ level: "warn", msg: `${open.length} entries have no commits attached. Entries written but never committed against.` });

  if (await git("-C", layout.root, "ls-files", "--error-unmatch", "--", layout.sources)) {
    findings.push({ level: "error", msg: `${layout.storePath}/sources.json is tracked by git and is ignored because repository sidecars are untrusted. Remove it from the index.` });
  }

  // --- enrichment queue ------------------------------------------
  const queue = await pendingMod.read(layout);
  if (queue.length) findings.push({ level: "info", msg: `${queue.length} ${queue.length === 1 ? "entry is" : "entries are"} missing a narrative. Run \`fieldbook pending\`.` });
  if (await Bun.file(layout.pending).exists()) {
    findings.push({
      level: "warn", msg: "A pending.json left by an earlier version is still here. The queue is derived from the entries now.",
      fix: async () => { await pendingMod.dropLegacyFile(layout); return "removed the stale pending.json"; },
    });
  }

  // --- rules -----------------------------------------------------
  // AGENTS.md is only expected when it is a target; with an explicit
  // list that leaves it out, creating it would be the very litter the
  // list exists to prevent.
  const agentsPath = join(layout.root, "AGENTS.md");
  if (sel.agents && !(await Bun.file(agentsPath).exists())) {
    findings.push({ level: "error", msg: "AGENTS.md is missing. Agents have no rules to read.", fix: () => reinject("AGENTS.md", "reinjected rules") });
  } else if (sel.agents) {
    // null means a link, a hard link or not a regular file: nothing safe to read.
    const text = await readInRepo(layout.root, agentsPath);
    if (text !== null && blocks.problems(text).length) blockProblems("AGENTS.md", text);
    else if (text !== null && !blocks.has(text, blocks.markers("rules", "html"))) {
      findings.push({ level: "warn", msg: "AGENTS.md exists but has no fieldbook block. Someone removed the markers.", fix: () => reinject("AGENTS.md", "reinjected rules") });
    }
  }
  const missingTargets: string[] = [];
  for (const target of new Set([...cfg.rules.targets, ...sel.targets.map((t) => t.file)])) {
    if (target === "AGENTS.md") continue;
    const p = join(layout.root, target);
    if (await Bun.file(p).exists()) {
      const text = await readInRepo(layout.root, p);
      if (text !== null) blockProblems(target, text);
      continue;
    }
    if (!cfg.rules.targets.includes(target)) continue;
    missingTargets.push(target);
    findings.push({ level: "warn", msg: `Configured rules target ${target} is missing.`, fix: () => reinject(target, `restored ${target}`) });
  }

  // --- hooks -----------------------------------------------------
  if (!(await hooks.binaryPresent())) {
    findings.push({
      level: "warn", msg: `No binary at ${binPath()}. Hooks fall back to PATH, and do nothing if fieldbook is not there.`,
      fix: async () => { const r = await hooks.installBinary(); return r ? `installed ${r.path}` : "could not install a binary"; },
    });
  }
  const hookState = await hooks.state(layout.root);
  for (const hook of hookState) {
    if (hook.problem === "legacy") {
      findings.push({
        level: "error", msg: `${hook.hook} is a non-shell hook that an earlier fieldbook wrapped in shell syntax, so it fails on every commit. The repair restores the original as ${hooks.ORIGINALS}/${hook.hook} and calls it.`,
        fix: async () => { await hooks.install(layout.root, layout.storePath); return `restored the original ${hook.hook}`; },
      });
      continue;
    }
    if (hook.problem === "non-shell") {
      findings.push({ level: "error", msg: `${hook.hook} is a non-shell hook with a fieldbook shell block in it, which its interpreter cannot run. Remove the block by hand, then run \`fieldbook init\`.` });
      continue;
    }
    if (!hook.installed) {
      findings.push({
        level: "warn",
        msg: hook.reason ? `${hook.hook} is not installed: ${hook.reason}.` : `${hook.hook} is not installed at the effective hooks path ${relative(layout.root, hook.path)}.`,
        ...(hook.reason ? {} : { fix: async () => { await hooks.install(layout.root, layout.storePath); return "installed Fieldbook hooks"; } }),
      });
    } else if (hook.store !== layout.storePath) {
      findings.push({
        level: "warn",
        msg: `${hook.hook} records commits into ${hook.store}/, not this store at ${layout.storePath}/.`,
        fix: async () => { await hooks.install(layout.root, layout.storePath); return `pointed hooks at ${layout.storePath}/`; },
      });
    }
  }

  // --- freshness -------------------------------------------------
  const scanned = await scan.run(layout.root, cfg, layout.storePath);
  const stale = await sources.staleWithReasons(layout, await sources.read(layout), await sources.build(layout, scanned));
  if (stale.length) {
    findings.push({ level: "info", msg: `${stale.length} generated section${stale.length === 1 ? " is" : "s are"} stale: ${stale.map((x) => x.section).join(", ")}. Run \`fieldbook sync\`.` });
  }

  // --- index -----------------------------------------------------
  const idxFile = Bun.file(layout.index);
  if (!(await idxFile.exists())) {
    findings.push({ level: "info", msg: "No search index yet.", fix: async () => { await indexer.save(layout, await indexer.build(layout)); return "rebuilt the index"; } });
  } else {
    const built = await indexer.build(layout);
    let current: indexer.Index | null = null;
    try { current = (await idxFile.json()) as indexer.Index; } catch { /* stale */ }
    if (!current || current.docs.length !== built.docs.length) {
      findings.push({ level: "info", msg: "Search index is out of date.", fix: async () => { await indexer.save(layout, built); return "rebuilt the index"; } });
    }
  }

  // --- gitignore -------------------------------------------------
  const gi = join(layout.root, ".gitignore");
  const giText = (await Bun.file(gi).exists()) ? await Bun.file(gi).text() : "";
  if (!giText.split(/\r?\n/).includes(`${layout.storePath}/index.json`)) {
    findings.push({
      level: "warn", msg: "index.json is not gitignored. Committing it conflicts on every merge.",
      fix: async () => { await ensureGitignore(layout.root, layout.storePath); return "gitignored the index"; },
    });
  }

  // --- report ----------------------------------------------------
  if (json) {
    say(JSON.stringify(await jsonReport(layout, sel, cfg.rules.targets, missingTargets, hookState, stale, findings), null, 2));
    return 0;
  }
  report(findings);

  const fixable = findings.filter((f) => f.fix);
  if (!fixable.length) { if (findings.every((f) => f.level === "info")) ok("Nothing to repair."); return 0; }

  say("");
  const go = wantFix || (isTTY() && (await confirm(`Repair ${fixable.length} of these?`, true)));
  if (!go) { say(c.gray("Run `fieldbook doctor --fix` to apply repairs.")); closePrompt(); return 1; }

  say("");
  await withLock(layout.store, async () => {
    for (const f of fixable) {
      try { ok(await f.fix!()); } catch (err) { warn(`could not repair: ${inline(String(err))}`); }
    }
  });
  closePrompt();
  return 0;
}

/** The machine-readable status. Field names are part of the interface
 *  other tools read; see the README before renaming any. */
async function jsonReport(
  layout: Layout, sel: rules.Selection, targets: string[], missingTargets: string[],
  hookState: hooks.HookState[], stale: { section: string; reason: sources.StaleReason }[], findings: Finding[],
) {
  const staleBy = new Map(stale.map((x) => [x.section, x.reason]));
  const names = (await Array.fromAsync(new Bun.Glob("**/*.{md,mmd}").scan({ cwd: layout.bank })).catch(() => [] as string[])).sort();
  const bank = [];
  for (const file of names) {
    const text = await Bun.file(join(layout.bank, file)).text();
    bank.push({
      file,
      path: `${layout.storePath}/bank/${file}`,
      tokens: Math.ceil(text.length / 4),
      unfilled: text.split("<!-- TODO:enrich -->").length - 1,
      stale: staleBy.get(file) ?? null,
    });
  }
  const count = (level: Finding["level"]) => findings.filter((f) => f.level === level).length;
  return {
    schema: JSON_SCHEMA,
    initialized: true,
    root: layout.root,
    store: layout.storePath,
    bank_dir: `${layout.storePath}/bank`,
    memory_index: `${layout.storePath}/bank/memory-index.md`,
    sources_file: `${layout.storePath}/sources.json`,
    tokens: {
      // Lean rules import nothing from the bank.
      always_loaded: sel.mode === "lean" ? 0 : bank.find((b) => b.file === "00-overview.md")?.tokens ?? 0,
      total: bank.reduce((n, b) => n + b.tokens, 0),
    },
    bank,
    stale,
    unfilled: bank.filter((b) => b.unfilled > 0).map((b) => ({ file: b.file, sections: b.unfilled })),
    hooks: {
      binary: await hooks.binaryPresent(),
      binary_path: binPath(),
      hooks: hookState.map((h) => ({ hook: h.hook, path: h.path, installed: h.installed, store: h.store, current: h.installed && h.store === layout.storePath, ...(h.reason ? { reason: h.reason } : {}) })),
    },
    rules: { mode: sel.mode, requested: sel.requested, agents: sel.agents, targets, missing: missingTargets },
    findings: findings.map((f) => ({ level: f.level, message: f.msg, fixable: Boolean(f.fix) })),
    summary: { errors: count("error"), warnings: count("warn"), notes: count("info") },
  };
}

function report(findings: Finding[]) {
  const errors = findings.filter((f) => f.level === "error");
  const warns = findings.filter((f) => f.level === "warn");
  const infos = findings.filter((f) => f.level === "info");
  if (!findings.length) { ok("Everything checks out."); return; }
  for (const f of errors) say(`${c.red("✗")} ${inline(f.msg)}`);
  for (const f of warns) say(`${c.yellow("!")} ${inline(f.msg)}`);
  for (const f of infos) say(`${c.gray("-")} ${inline(f.msg)}`);
  say("");
  say(c.gray(`${errors.length} errors, ${warns.length} warnings, ${infos.length} notes`));
}

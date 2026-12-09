/** fieldbook doctor: find drift, and offer to repair it.
 *
 *  Every file-based tool needs this or support becomes hand-editing YAML
 *  over someone's shoulder. */
import { relative, join } from "node:path";
import { requireLayout, binPath } from "../paths.ts";
import { load } from "../config.ts";
import * as entryMod from "../logs/entry.ts";
import * as pendingMod from "../logs/pending.ts";
import * as rules from "../rules/inject.ts";
import * as hooks from "../hooks/install.ts";
import * as indexer from "../indexer.ts";
import * as blocks from "../util/blocks.ts";
import { FILES } from "../bank/write.ts";
import { redact } from "../redact.ts";
import { commitExists, hasCommits } from "../util/sh.ts";
import { heading, say, ok, warn, c, confirm, isTTY, closePrompt } from "../util/term.ts";

type Finding = { level: "error" | "warn" | "info"; msg: string; fix?: () => Promise<string> };

export async function doctor(argv: string[]): Promise<number> {
  const wantFix = argv.includes("--fix");
  const layout = await requireLayout();
  const cfg = await load(layout);
  const findings: Finding[] = [];

  heading("fieldbook doctor");

  // --- bank ------------------------------------------------------
  for (const f of FILES) {
    const p = join(layout.bank, f);
    if (!(await Bun.file(p).exists())) { findings.push({ level: "error", msg: `Missing bank file ${f}. Run \`fieldbook sync\`.` }); continue; }
    const text = await Bun.file(p).text();
    const todos = text.split("<!-- TODO:enrich -->").length - 1;
    if (todos) findings.push({ level: "info", msg: `${f} has ${todos} section${todos === 1 ? "" : "s"} still needing narrative.` });
  }

  // --- entries ---------------------------------------------------
  const entries = await entryMod.listHot(layout);
  const hasHistory = await hasCommits();
  let orphans = 0;
  for (const e of entries) {
    const rel = relative(layout.root, e.path);
    if (!e.id) { findings.push({ level: "error", msg: `${rel} has no id in its frontmatter.` }); continue; }
    if (!e.date || Number.isNaN(Date.parse(e.date))) {
      findings.push({
        level: "warn", msg: `${rel} has no usable date, so it will never expire.`,
        fix: async () => { e.date = new Date().toISOString(); await entryMod.write(e); return `dated ${e.id}`; },
      });
    }
    if (hasHistory) {
      for (const sha of e.commits) {
        if (!(await commitExists(sha))) {
          orphans += 1;
          findings.push({
            level: "warn", msg: `${rel} references ${sha}, which is not in this repository. A rebase or a force-push usually explains it.`,
            fix: async () => {
              e.commits = e.commits.filter((s) => s !== sha);
              await entryMod.write(e);
              return `unlinked ${sha} from ${e.id}`;
            },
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
          fix: async () => { e.body = r.text; await entryMod.write(e); return `redacted ${e.id}`; },
        });
      }
      for (const s of r.suspicious.slice(0, 2)) {
        findings.push({ level: "info", msg: `${rel} contains a high-entropy string worth a glance: ${s.slice(0, 24)}...` });
      }
    }
  }

  const open = entries.filter((e) => e.commits.length === 0);
  if (open.length > 3) findings.push({ level: "warn", msg: `${open.length} entries have no commits attached. Entries written but never committed against.` });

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
  const agentsPath = join(layout.root, "AGENTS.md");
  if (!(await Bun.file(agentsPath).exists())) {
    findings.push({ level: "error", msg: "AGENTS.md is missing. Agents have no rules to read.", fix: async () => { await rules.inject(layout.root, await rules.detect(layout.root)); return "reinjected rules"; } });
  } else {
    const text = await Bun.file(agentsPath).text();
    if (!blocks.has(text, blocks.markers("rules", "html"))) {
      findings.push({ level: "warn", msg: "AGENTS.md exists but has no fieldbook block. Someone removed the markers.", fix: async () => { await rules.inject(layout.root, await rules.detect(layout.root)); return "reinjected rules"; } });
    }
  }
  for (const target of cfg.rules.targets) {
    const p = join(layout.root, target);
    if (!(await Bun.file(p).exists())) findings.push({ level: "warn", msg: `Configured rules target ${target} is missing.`, fix: async () => { await rules.inject(layout.root, await rules.detect(layout.root)); return `restored ${target}`; } });
  }

  // --- hooks -----------------------------------------------------
  if (!(await hooks.binaryPresent())) {
    findings.push({
      level: "warn", msg: `No binary at ${binPath()}. Hooks fall back to PATH, and do nothing if fieldbook is not there.`,
      fix: async () => { const r = await hooks.installBinary(); return r ? `installed ${r.path}` : "could not install a binary"; },
    });
  }
  const missingHooks = await hooks.missing(layout.root);
  for (const hook of missingHooks) findings.push({
    level: "warn",
    msg: `${hook.hook} is not installed at the effective hooks path ${relative(layout.root, hook.path)}.`,
    fix: async () => { await hooks.install(layout.root); return "installed Fieldbook hooks"; },
  });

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
  if (!giText.includes(".fieldbook/index.json")) {
    findings.push({
      level: "warn", msg: "index.json is not gitignored. Committing it conflicts on every merge.",
      fix: async () => { await Bun.write(gi, `${giText.replace(/\s*$/, "")}\n\n# fieldbook: generated, rebuilt on demand\n.fieldbook/index.json\n.fieldbook/.state.json\n`); return "gitignored the index"; },
    });
  }

  // --- report ----------------------------------------------------
  report(findings);

  const fixable = findings.filter((f) => f.fix);
  if (!fixable.length) { if (findings.every((f) => f.level === "info")) ok("Nothing to repair."); return 0; }

  say("");
  const go = wantFix || (isTTY() && (await confirm(`Repair ${fixable.length} of these?`, true)));
  if (!go) { say(c.gray("Run `fieldbook doctor --fix` to apply repairs.")); closePrompt(); return 1; }

  say("");
  for (const f of fixable) {
    try { ok(await f.fix!()); } catch (err) { warn(`could not repair: ${String(err)}`); }
  }
  closePrompt();
  return 0;
}

function report(findings: Finding[]) {
  const errors = findings.filter((f) => f.level === "error");
  const warns = findings.filter((f) => f.level === "warn");
  const infos = findings.filter((f) => f.level === "info");
  if (!findings.length) { ok("Everything checks out."); return; }
  for (const f of errors) say(`${c.red("✗")} ${f.msg}`);
  for (const f of warns) say(`${c.yellow("!")} ${f.msg}`);
  for (const f of infos) say(`${c.gray("-")} ${f.msg}`);
  say("");
  say(c.gray(`${errors.length} errors, ${warns.length} warnings, ${infos.length} notes`));
}

/** Rules injection.
 *
 *  AGENTS.md holds the real rules. Every other tool file gets a short
 *  stub pointing at it. Stubs are written only for tools actually
 *  detected, because dropping eight config files into a repo that uses
 *  one of them is litter, and one of those files is a real config that
 *  could be overwritten.
 *
 *  Everything is written inside a managed block, so `sync` can rewrite
 *  the rules without touching a line you wrote yourself. */
import { join, dirname } from "node:path";
import { mkdir, stat } from "node:fs/promises";
import * as blocks from "../util/blocks.ts";
import { assertNoLinks, atomicWrite, readInRepo } from "../util/fs.ts";
import { STORE } from "../paths.ts";

export type Target = {
  id: string;
  tool: string;
  file: string;
  comment: "html" | "hash";
  /** Paths whose presence means this tool is in use here. */
  signals: string[];
  /** Never written automatically: it is a real config file with its own
   *  schema, and clobbering it would break the user's setup. */
  readOnly?: boolean;
  note?: string;
};

export const TARGETS: Target[] = [
  { id: "claude", tool: "Claude Code", file: "CLAUDE.md", comment: "html", signals: ["CLAUDE.md", ".claude"] },
  { id: "cursor", tool: "Cursor", file: ".cursor/rules/fieldbook.mdc", comment: "html", signals: [".cursor", ".cursorrules"] },
  { id: "cline", tool: "Cline", file: ".clinerules", comment: "html", signals: [".clinerules", ".clinerules/"] },
  { id: "windsurf", tool: "Windsurf", file: ".windsurfrules", comment: "html", signals: [".windsurfrules", ".windsurf"] },
  { id: "copilot", tool: "GitHub Copilot", file: ".github/copilot-instructions.md", comment: "html", signals: [".github/copilot-instructions.md"] },
  { id: "junie", tool: "Junie", file: ".junie/guidelines.md", comment: "html", signals: [".junie"] },
  { id: "gemini", tool: "Gemini CLI", file: "GEMINI.md", comment: "html", signals: ["GEMINI.md", ".gemini"] },
  {
    id: "aider", tool: "Aider", file: ".aider.conf.yml", comment: "hash", signals: [".aider.conf.yml", ".aider.chat.history.md"],
    readOnly: true,
    note: "add `read: [.fieldbook/bank/00-overview.md]` to .aider.conf.yml by hand",
  },
];

/** Names accepted by FIELDBOOK_TARGETS and --targets: `agents` for
 *  AGENTS.md plus every tool file fieldbook can write. Aider is left out
 *  because its file is a real config that is never written. */
export const TARGET_NAMES = ["agents", ...TARGETS.filter((t) => !t.readOnly).map((t) => t.id)];

export function parseTargets(value: string): string[] {
  const ids = [...new Set(value.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const unknown = ids.filter((x) => !TARGET_NAMES.includes(x));
  if (!ids.length || unknown.length) {
    throw new Error(`Unknown rules target${unknown.length === 1 ? "" : "s"} ${unknown.length ? `"${unknown.join(", ")}"` : "(empty list)"}. Use a comma list from: ${TARGET_NAMES.join(", ")}.`);
  }
  return ids;
}

/** `lean` is for a caller that already indexes the bank in its own
 *  always-loaded file, where importing 00-overview.md would load the
 *  same facts twice. */
export type RulesMode = "full" | "lean";
export const RULES_MODES: RulesMode[] = ["full", "lean"];

export function parseRulesMode(value: string): RulesMode {
  const mode = value.trim().toLowerCase();
  if (!(RULES_MODES as string[]).includes(mode)) throw new Error(`Unknown rules mode "${value}". Use one of: ${RULES_MODES.join(", ")}.`);
  return mode as RulesMode;
}

/** The mode from FIELDBOOK_RULES (the --rules flag is folded into it),
 *  else the one saved in config, else full. */
export function rulesMode(saved?: RulesMode): RulesMode {
  const fromEnv = process.env.FIELDBOOK_RULES;
  return fromEnv !== undefined ? parseRulesMode(fromEnv) : saved ?? "full";
}

export type Selection = {
  /** Whether AGENTS.md is written. */
  agents: boolean;
  targets: Target[];
  /** The explicit list, or null when targets were detected. */
  requested: string[] | null;
  mode: RulesMode;
  /** Names in the saved list that fieldbook does not know, left out. */
  ignored: string[];
};

/** Which rules files to write. An explicit list (env or flag, else the
 *  one saved in config by an earlier run) is followed exactly, so a
 *  caller that manages its own tool files never finds new ones appearing.
 *  Without a list, behaviour is detection as it has always been. */
export async function select(root: string, opts: { allTools?: boolean; saved?: string[]; savedMode?: RulesMode } = {}): Promise<Selection> {
  const mode = rulesMode(opts.savedMode);
  const fromEnv = process.env.FIELDBOOK_TARGETS;
  // A typo in config.yml (or a name from a newer version) must not stop
  // every command: unknown saved names are dropped and reported. An
  // explicit flag or variable is still checked strictly.
  const savedIds = [...new Set((opts.saved ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const ignored = fromEnv !== undefined ? [] : savedIds.filter((x) => !TARGET_NAMES.includes(x));
  const known = savedIds.filter((x) => TARGET_NAMES.includes(x));
  const requested = fromEnv !== undefined ? parseTargets(fromEnv) : known.length ? known : null;
  if (requested) return { agents: requested.includes("agents"), targets: TARGETS.filter((t) => requested.includes(t.id)), requested, mode, ignored };
  return { agents: true, targets: opts.allTools ? TARGETS : await detect(root), requested: null, mode, ignored };
}

/** The files a selection writes, as recorded in config. Detected mode
 *  keeps its historical shape: tool files only, AGENTS.md implied. */
export function selectedFiles(sel: Selection): string[] {
  const files = sel.targets.map((t) => t.file);
  return sel.requested && sel.agents ? ["AGENTS.md", ...files] : files;
}

async function exists(p: string): Promise<boolean> {
  if (await Bun.file(p).exists()) return true;
  try { await stat(p); return true; } catch { return false; }
}

export async function detect(root: string): Promise<Target[]> {
  const found: Target[] = [];
  for (const t of TARGETS) {
    for (const sig of t.signals) {
      if (await exists(join(root, sig.replace(/\/$/, "")))) { found.push(t); break; }
    }
  }
  return found;
}

/** The command an agent runs to start an entry. A non-default store is
 *  spelled out, because an agent shell has no FIELDBOOK_STORE set. */
export function logCommand(store: string): string {
  return store === STORE ? "fieldbook log --new" : `fieldbook log --new --store ${store}`;
}

/** The canonical rules. Short on purpose: rules nobody finishes reading
 *  are rules nobody follows. */
export function rulesBody(store = STORE): string {
  return `## Project memory

@${store}/bank/00-overview.md

The file above is this repository's memory. The direct import loads it
before work starts. The rest of the bank lives in \`${store}/bank/\`.
Read \`${store}/bank/memory-index.md\` first: it summarizes every bank
file with a token estimate, so you load only the files a change needs,
usually when it touches architecture, conventions or a past decision.

**Before changing anything:** check \`${store}/bank/04-decisions.md\` for
a decision that already covers what you are about to do. Contradicting a
recorded decision without saying so is the specific failure this exists
to prevent.

**After changing anything:** append a task entry to
\`${store}/logs/hot/\`. One file per task, not per commit. Record what
changed, why, what you decided, and what you rejected.
\`${logCommand(store)}\` prints a correctly-shaped file to fill in.

Set \`durable: true\` in the entry frontmatter when the change embeds a
decision that will still matter in six months. The flag keeps the entry
hot until someone chooses whether to promote it into the permanent bank.

**Keep narrative current:** at task end, fill relevant \`TODO:enrich\`
sections in product context, active work, features, and pitfalls. When a
decision is made, record rejected alternatives in \`04-decisions.md\` or
the durable task entry. When a failure teaches a reusable lesson, append it
to \`13-errors.md\`. Mark anything reconstructed rather than witnessed as
\`inferred\`.

**If anything you learn contradicts the bank, update the bank.**`;
}

/** The lean rules: where the memory is, how to log, and the two rules
 *  that matter most. Kept near 100 tokens because it loads every session. */
export function leanBody(store = STORE): string {
  return `## Project memory

Memory is in \`${store}/bank/\`. Read \`${store}/bank/memory-index.md\` and load only the files a change needs.

- Before a change, check \`${store}/bank/04-decisions.md\`; never contradict a recorded decision silently.
- After a change, run \`${logCommand(store)}\` and fill in the task entry it creates.`;
}

function stubBody(store: string): string {
  return `This project's rules live in \`AGENTS.md\` at the repository root.
Read it first. It is the single source of truth for how to work here.

Project memory: \`${store}/bank/\`. Start from
\`${store}/bank/memory-index.md\` and load only what the change needs.`;
}

export type InjectResult = { file: string; action: "created" | "updated" | "unchanged" | "skipped"; note?: string };

/** Write one managed block. A file reached through a symlink (or a
 *  symlinked folder on the way to it) is skipped: writing would replace
 *  the link, or follow it out of the repository. */
async function writeManaged(root: string, path: string, name: string, comment: "html" | "hash", content: string, header: string): Promise<Omit<InjectResult, "file">> {
  try { await assertNoLinks(root, path); } catch (error) {
    return { action: "skipped", note: (error as Error).message };
  }
  await mkdir(dirname(path), { recursive: true });
  const f = Bun.file(path);
  const had = await f.exists();
  const existing = had ? await readInRepo(root, path) : header;
  if (existing === null) return { action: "skipped", note: `${path} is larger than 1 MB, hard-linked, or not valid UTF-8, so it was left unchanged` };
  const m = blocks.markers(name, comment);
  let next: string;
  // A broken block is the owner's to fix; the other files still update.
  try { next = blocks.upsert(existing, m, content); } catch (error) {
    return { action: "skipped", note: (error as Error).message };
  }
  if (had && next === existing) return { action: "unchanged" };
  await atomicWrite(path, next, root);
  return { action: had ? "updated" : "created" };
}

/** Write the rules into AGENTS.md (when `includeAgents`) and each target.
 *  When AGENTS.md is not a target, a stub pointing at it could point at
 *  nothing, so each target carries the full rules instead. */
export async function inject(root: string, targets: Target[], store = STORE, includeAgents = true, mode: RulesMode = "full"): Promise<InjectResult[]> {
  const out: InjectResult[] = [];
  const body = mode === "lean" ? leanBody(store) : rulesBody(store);

  if (includeAgents) {
    const agentsPath = join(root, "AGENTS.md");
    const r = await writeManaged(
      root, agentsPath, "rules", "html", body,
      `# Agent rules\n\nInstructions for any AI agent working in this repository.\n\n`,
    );
    out.push({ file: "AGENTS.md", ...r });
  }

  for (const t of targets) {
    if (t.readOnly) {
      out.push({ file: t.file, action: "skipped", note: t.note?.replaceAll(`${STORE}/`, () => `${store}/`) });
      continue;
    }
    if (t.id === "claude") {
      // Claude Code resolves @-imports, so its stub carries the real
      // import rather than a pointer. A pointer is followed unreliably;
      // an import is loaded before the first tool call.
      const claude = !includeAgents
        ? body
        : mode === "lean"
          ? "@AGENTS.md\n\nThe rules in `AGENTS.md` govern this repository."
          : `@AGENTS.md\n@${store}/bank/00-overview.md\n\nThe rules in \`AGENTS.md\` govern this repository. The bank above is its memory;\n\`${store}/bank/memory-index.md\` lists the rest for selective loading.`;
      const r = await writeManaged(root, join(root, t.file), "rules", t.comment, claude, `# ${"Claude Code"} instructions\n\n`);
      out.push({ file: t.file, ...r });
      continue;
    }
    // The lean rules are no longer than the stub, and unlike the stub they
    // still work in a tool that does not follow the pointer to AGENTS.md.
    const stub = includeAgents && mode === "full" ? stubBody(store) : body;
    const r = await writeManaged(root, join(root, t.file), "rules", t.comment, stub, "");
    out.push({ file: t.file, ...r });
  }

  return out;
}

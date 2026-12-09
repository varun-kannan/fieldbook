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
import { atomicWrite } from "../util/fs.ts";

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

/** The canonical rules. Short on purpose: rules nobody finishes reading
 *  are rules nobody follows. */
export function rulesBody(): string {
  return `## Project memory

@.fieldbook/bank/00-overview.md

The file above is this repository's memory. The direct import loads it
before work starts. The rest of the bank lives in
\`.fieldbook/bank/\` and is worth reading when a change touches
architecture, conventions or a past decision.

**Before changing anything:** check \`.fieldbook/bank/04-decisions.md\` for
a decision that already covers what you are about to do. Contradicting a
recorded decision without saying so is the specific failure this exists
to prevent.

**After changing anything:** append a task entry to
\`.fieldbook/logs/hot/\`. One file per task, not per commit. Record what
changed, why, what you decided, and what you rejected. \`fieldbook log
--new\` prints a correctly-shaped file to fill in.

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

function stubBody(): string {
  return `This project's rules live in \`AGENTS.md\` at the repository root.
Read it first. It is the single source of truth for how to work here.

Project memory: \`.fieldbook/bank/\`.`;
}

export type InjectResult = { file: string; action: "created" | "updated" | "unchanged" | "skipped"; note?: string };

async function writeManaged(path: string, name: string, comment: "html" | "hash", content: string, header: string): Promise<InjectResult["action"]> {
  await mkdir(dirname(path), { recursive: true });
  const f = Bun.file(path);
  const had = await f.exists();
  const existing = had ? await f.text() : header;
  const m = blocks.markers(name, comment);
  const next = blocks.upsert(existing, m, content);
  if (had && next === existing) return "unchanged";
  await atomicWrite(path, next);
  return had ? "updated" : "created";
}

export async function inject(root: string, targets: Target[]): Promise<InjectResult[]> {
  const out: InjectResult[] = [];

  const agentsPath = join(root, "AGENTS.md");
  const action = await writeManaged(
    agentsPath, "rules", "html", rulesBody(),
    `# Agent rules\n\nInstructions for any AI agent working in this repository.\n\n`,
  );
  out.push({ file: "AGENTS.md", action });

  for (const t of targets) {
    if (t.id === "claude") {
      // Claude Code resolves @-imports, so its stub carries the real
      // import rather than a pointer. A pointer is followed unreliably;
      // an import is loaded before the first tool call.
      const a = await writeManaged(
        join(root, t.file), "rules", t.comment,
        `@AGENTS.md\n@.fieldbook/bank/00-overview.md\n\nThe rules in \`AGENTS.md\` govern this repository. The bank above is its memory.`,
        `# ${"Claude Code"} instructions\n\n`,
      );
      out.push({ file: t.file, action: a });
      continue;
    }
    if (t.readOnly) {
      out.push({ file: t.file, action: "skipped", note: t.note });
      continue;
    }
    const a = await writeManaged(join(root, t.file), "rules", t.comment, stubBody(), "");
    out.push({ file: t.file, action: a });
  }

  return out;
}

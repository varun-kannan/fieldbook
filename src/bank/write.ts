/** Rendering the bank.
 *
 *  Every file is split into a generated block and the space around it.
 *  `sync` regenerates the block and never touches anything else, which is
 *  also how a schema change in a later version upgrades an existing
 *  install without eating hand edits. */
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { Layout } from "../paths.ts";
import type { Scan } from "../scan/index.ts";
import type { Mined } from "../git/mine.ts";
import * as blocks from "../util/blocks.ts";

export type Interview = {
  what: string; who: string; breaks: string; strange: string; dontTouch: string;
  services: string; boundaries: string; deploy: string;
};

export const EMPTY_INTERVIEW: Interview = {
  what: "", who: "", breaks: "", strange: "", dontTouch: "", services: "", boundaries: "", deploy: "",
};

export const FILES = [
  "00-overview.md", "01-architecture.md", "02-stack.md", "03-conventions.md",
  "04-decisions.md", "05-glossary.md", "06-gotchas.md",
] as const;

const TODO = "<!-- TODO:enrich -->";
const gen = (name: string) => blocks.markers(`generated:${name}`, "html");

const orTodo = (s: string, hint: string) => (s.trim() ? s.trim() : `${TODO}\n_${hint}_`);
const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_Nothing detected._");

/** Write a bank file, preserving whatever lives outside the generated block. */
async function put(path: string, name: string, generated: string, scaffold: string) {
  const f = Bun.file(path);
  const existing = (await f.exists()) ? await f.text() : scaffold;
  await Bun.write(path, blocks.upsert(existing, gen(name), generated));
}

/** Write the bank.
 *
 *  `seed` is the whole distinction between init and sync. Interview
 *  answers and anything else a person writes are CURATED: they are
 *  written once, outside the generated block, and never regenerated.
 *  Only scan-derived facts live inside the block sync rewrites.
 *
 *  Putting curated prose inside a generated block would mean `sync` ate
 *  your words, which is exactly the failure managed blocks exist to
 *  prevent. */
export async function writeBank(
  layout: Layout, scan: Scan, mined: Mined, iv: Interview, projectName: string,
  opts: { seed?: boolean } = {},
): Promise<string[]> {
  await mkdir(layout.bank, { recursive: true });
  const written: string[] = [];
  const w = async (file: string, name: string, generated: string, scaffold: string) => {
    const p = join(layout.bank, file);
    await put(p, name, generated, scaffold);
    written.push(p);
  };

  await w("00-overview.md", "overview", overview(scan, mined, projectName), seedOverview(projectName, iv, opts.seed ?? false));
  await w("01-architecture.md", "architecture", architecture(scan, mined), seedArchitecture(iv, opts.seed ?? false));
  await w("02-stack.md", "stack", stack(scan), scaffoldOf("Stack", "Languages, frameworks, versions and infrastructure. Generated; edit the manifests instead."));
  await w("03-conventions.md", "conventions", conventionsDoc(scan, mined), scaffoldOf("Conventions", "How code is written here. The tools below are the source of truth; this file only records which ones govern the repo."));
  await w("04-decisions.md", "decisions-header", decisionsHeader(), scaffoldDecisions());

  // Fully curated: seeded once, then left alone forever.
  if (opts.seed) {
    await writeOnce(join(layout.bank, "05-glossary.md"), seedGlossary(iv));
    await writeOnce(join(layout.bank, "06-gotchas.md"), seedGotchas(iv, mined));
  }
  written.push(join(layout.bank, "05-glossary.md"), join(layout.bank, "06-gotchas.md"));

  await Bun.write(join(layout.bank, "flow.mmd"), flowchart(scan));
  written.push(join(layout.bank, "flow.mmd"));
  return written;
}

async function writeOnce(path: string, content: string) {
  if (await Bun.file(path).exists()) return;
  await Bun.write(path, content);
}

/* ---------------------------------------------------------------- */

function scaffoldOf(title: string, lede: string) {
  return `# ${title}\n\n${lede}\n\n`;
}

function seedOverview(name: string, iv: Interview, seed: boolean) {
  const head = `# ${name}\n\nThis file is imported into your agent rules, so it is the one page every\nagent session reads before touching code. Keep it short enough to stay read.\n\n`;
  if (!seed) return head;
  return `${head}## What this is\n\n${orTodo(iv.what, "Two sentences: what this does, and for what.")}\n\n## Who uses it\n\n${orTodo(iv.who, "Internal service, public API, CLI, library.")}\n\n## Before you change anything\n\n${iv.dontTouch.trim() ? `**Do not touch:** ${iv.dontTouch.trim()}` : `${TODO}\n_What should nobody touch without asking? This is the highest-value line in the bank._`}\n\n${iv.breaks.trim() ? `**What newcomers break first:** ${iv.breaks.trim()}\n\n` : ""}`;
}

function seedArchitecture(iv: Interview, seed: boolean) {
  const head = `# Architecture\n\nHow the pieces fit together, and why they are divided this way.\n\n`;
  if (!seed) return head;
  return `${head}## How the pieces fit\n\n${orTodo(iv.boundaries || iv.services, "The table below is structure. This is intent: what crosses the boundaries, and what must never.")}\n\n`;
}

function seedGlossary(iv: Interview) {
  return `# Glossary\n\nDomain terms that mean something specific in this codebase. An agent that\nguesses these guesses wrong.\n\n${iv.strange.trim() ? `## Terms that mean something specific here\n\n${iv.strange.trim()}\n` : `${TODO}\n`}`;
}

function seedGotchas(iv: Interview, mined: Mined) {
  const lines: string[] = [`# Gotchas`, ``, `Landmines. Things that look wrong and are not, and things that look fine`, `and are not.`, ``];
  if (iv.breaks.trim()) lines.push(`## What newcomers break first`, ``, iv.breaks.trim(), ``);
  if (iv.dontTouch.trim()) lines.push(`## Do not touch`, ``, iv.dontTouch.trim(), ``);
  if (iv.deploy.trim()) lines.push(`## Deployment`, ``, iv.deploy.trim(), ``);
  const churny = mined.churn[0];
  if (churny && churny.commits > 20) {
    lines.push(`## Churn`, ``, `\`${churny.path}\` has ${churny.commits} commits in the last year, more than`, `anywhere else. High churn is either the heart of the product or an area`, `that keeps being got wrong. Worth knowing which.`, ``);
  }
  if (lines.length <= 5) lines.push(TODO, ``);
  return lines.join("\n");
}
function scaffoldDecisions() {
  return `# Decisions\n\nArchitecture decision records. Entries arrive here two ways: written by\nhand, or promoted out of an expiring task log. Promotion is the point of\nthe retention system.\n\n`;
}

function overview(scan: Scan, mined: Mined, name: string): string {
  const langs = Object.entries(scan.graph.languages)
    .filter(([l]) => !["Markdown", "YAML"].includes(l))
    .sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l]) => l).join(", ");
  const mods = scan.graph.modules.slice(0, 6).map((m) => `\`${m.name}\``).join(", ");

  return `## Shape of the code

${langs ? `Mostly ${langs}.` : ""} ${scan.fileCount} files scanned${mods ? `, organised into ${mods}` : ""}.
${mined.commits ? `${mined.commits} commits in the last 12 months.` : "No commit history mined yet."}
Full module map in \`01-architecture.md\`.

## How to record your work

After making a change, append a task entry to \`.fieldbook/logs/hot/\`.
One file per task, not per commit. Frontmatter first, then the sections:

\`\`\`yaml
---
id: t-xxxxxx        # fieldbook log --new prints one
title: short summary
branch: feat/whatever
origin: witnessed   # you were there; "inferred" means reconstructed later
durable: false      # true if this carries a decision worth keeping forever
---
\`\`\`

Set \`durable: true\` when the change embeds a real decision, including
what you rejected and why. That flag is the only thing that lifts your
reasoning into this bank before the entry expires.

If anything you learn contradicts this bank, update the bank.`;
}

function architecture(scan: Scan, mined: Mined): string {
  const rows = scan.graph.modules.slice(0, 20).map((m) => {
    const deps = m.dependsOn.length ? m.dependsOn.map((d) => `\`${d}\``).join(", ") : "—";
    const churn = mined.churn.find((c) => c.path === m.name)?.commits ?? 0;
    return `| \`${m.name}\` | ${m.files} | ${deps} | ${m.dependedOnBy} | ${churn} |`;
  }).join("\n");

  const hot = mined.churn.slice(0, 5).map((c) => `\`${c.path}\` (${c.commits})`).join(", ");
  const owners = mined.owners.slice(0, 8).map((o) => `| \`${o.path}\` | ${o.author} | ${o.share}% |`).join("\n");

  return `## Module map

| Module | Files | Depends on | Depended on by | Commits |
|---|---:|---|---:|---:|
${rows || "| _no modules detected_ | | | | |"}

${scan.graph.entrypoints.length ? `**Entry points:** ${scan.graph.entrypoints.map((e) => `\`${e}\``).join(", ")}` : ""}

${hot ? `**Where the work happens:** ${hot}. Churn is the honest signal for which parts of this repo are actually alive.` : ""}

${owners ? `## Who to ask\n\n| Area | Most commits | Share |\n|---|---|---:|\n${owners}` : ""}

${scan.workspaces.length ? `## Workspaces\n\nThis is a monorepo: ${scan.workspaces.map((w) => `\`${w}\``).join(", ")}.\nv1 keeps one bank at the repository root. Per-package banks are a later change.` : ""}

${scan.graph.envVars.length ? `## Environment\n\n${bullets(scan.graph.envVars.slice(0, 30).map((v) => `\`${v}\``))}` : ""}`;
}

function stack(scan: Scan): string {
  if (!scan.stacks.length) return `_No manifests detected._`;
  const parts = scan.stacks.map((s) => {
    const top = s.deps.filter((d) => !d.dev).slice(0, 14).map((d) => `\`${d.name}@${d.version}\``).join(", ");
    const dev = s.deps.filter((d) => d.dev).slice(0, 10).map((d) => `\`${d.name}\``).join(", ");
    const scripts = Object.entries(s.scripts).slice(0, 12).map(([k, v]) => `| \`${k}\` | \`${v}\` |`).join("\n");
    return `### ${s.ecosystem}

Declared in \`${s.manifest}\`${s.name ? ` as \`${s.name}\`` : ""}${s.runtimeVersion ? `, ${s.runtimeVersion}` : ""}.

${top ? `**Runtime dependencies:** ${top}` : ""}
${dev ? `\n**Development:** ${dev}` : ""}

${scripts ? `| Script | Runs |\n|---|---|\n${scripts}` : ""}`;
  });
  return parts.join("\n\n");
}

function conventionsDoc(scan: Scan, mined: Mined): string {
  const tools = scan.conventions.map((c) => {
    const notes = c.notes.length ? ` — ${c.notes.join("; ")}` : "";
    return `- **${c.tool}** via \`${c.file}\`${notes}`;
  }).join("\n");

  const style = mined.messageStyle;
  const commitNote = style.conventional
    ? `Commits follow Conventional Commits. Most used: ${style.prefixes.slice(0, 6).map((p) => `\`${p.prefix}\``).join(", ")}.`
    : style.prefixes.length
      ? `Commit subjects commonly start with ${style.prefixes.slice(0, 5).map((p) => `\`${p.prefix}\``).join(", ")}.`
      : `No consistent commit message convention detected.`;

  return `## Tooling

${tools || "_No linter or formatter config detected._"}

These files are the source of truth. Read them rather than trusting a
summary here, which is why this section stays a list of pointers.

## Commit messages

${commitNote}

${style.sampleSubjects.length ? `Recent subjects:\n\n${bullets(style.sampleSubjects.map((s) => `\`${s}\``))}` : ""}`;
}

function decisionsHeader(): string {
  return `Records below are append-only. Each one carries a status and, where it
came from a task log, a pointer back to the task it was promoted from.

Format: \`### ADR-NNN — title\`, then status, then the decision and what
was rejected. Do not delete records. Supersede them with a new one and
mark the old one superseded.`;
}

function flowchart(scan: Scan): string {
  const mods = scan.graph.modules.slice(0, 14);
  const idOf = new Map<string, string>();
  mods.forEach((m, i) => idOf.set(m.name, `m${i}`));
  const nodes = mods.map((m) => `  ${idOf.get(m.name)}["${m.name}<br/><small>${m.files} files</small>"]`);
  const edges: string[] = [];
  for (const m of mods) {
    for (const d of m.dependsOn) {
      const to = idOf.get(d);
      if (to) edges.push(`  ${idOf.get(m.name)} --> ${to}`);
    }
  }
  return `%% Generated by fieldbook. Confirmed at init; regenerated by \`fieldbook sync\`.\nflowchart TD\n${nodes.join("\n")}\n${edges.join("\n")}\n`;
}

export { flowchart };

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
import { relativeTime, type Mined } from "../git/mine.ts";
import type { RulesMode } from "../rules/inject.ts";
import * as blocks from "../util/blocks.ts";
import { erDiagram } from "../scan/details.ts";
import { currentBranch } from "../util/sh.ts";
import { redact } from "../redact.ts";
import { atomicWrite } from "../util/fs.ts";
import { cell, inline, label } from "../util/text.ts";
import { warn } from "../util/term.ts";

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
  "07-project-brief.md", "08-system-patterns.md", "09-active-context.md",
  "10-security.md", "memory-index.md",
  "11-product-context.md", "12-progress.md", "13-errors.md",
] as const;

/** Bank outputs fieldbook owns whole, rewritten without a managed block. */
export const WHOLE_FILES = ["flow.mmd", "er.mmd", "request-flow.mmd", "packages.mmd"] as const;

const TODO = "<!-- TODO:enrich -->";
const gen = (name: string) => blocks.markers(`generated:${name}`, "html");

const orTodo = (s: string, hint: string) => (s.trim() ? s.trim() : `${TODO}\n_${hint}_`);
const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_Nothing detected._");

/** Write a bank file, preserving whatever lives outside the generated block. */
async function put(path: string, name: string, generated: string, scaffold: string) {
  const f = Bun.file(path);
  const existing = (await f.exists()) ? await f.text() : scaffold;
  await atomicWrite(path, blocks.upsert(existing, gen(name), generated));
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
/**
 *  `only` names the sections to regenerate (bank-relative paths, as in
 *  sources.json). A section outside it is left as it is, unless its file
 *  or generated block is missing, in which case it is written anyway.
 *  The memory index is always rebuilt because it measures the others. */
export async function writeBank(
  layout: Layout, scan: Scan, mined: Mined, iv: Interview, projectName: string,
  opts: { seed?: boolean; only?: Set<string>; rulesMode?: RulesMode } = {},
): Promise<string[]> {
  await mkdir(layout.bank, { recursive: true });
  const written: string[] = [];
  const keep = async (file: string, name?: string): Promise<boolean> => {
    if (!opts.only || opts.only.has(file)) return false;
    const f = Bun.file(join(layout.bank, file));
    if (!(await f.exists())) return false;
    return name === undefined || blocks.has(await f.text(), gen(name));
  };
  const w = async (file: string, name: string, generated: string, scaffold: string) => {
    const p = join(layout.bank, file);
    try {
      if (file !== "memory-index.md" && (await keep(file, name))) return;
      await put(p, name, generated, scaffold);
      written.push(p);
    } catch (error) {
      warn(`${inline(p)}: ${inline(error instanceof Error ? error.message : String(error))}`);
    }
  };
  const whole = async (file: string, content: string) => {
    const path = join(layout.bank, file);
    try {
      if (await keep(file)) return;
      await atomicWrite(path, content);
      written.push(path);
    } catch (error) {
      warn(`${inline(path)}: ${inline(error instanceof Error ? error.message : String(error))}`);
    }
  };

  const r = await renderSections(layout, scan, mined, projectName);
  const block = async (file: string, scaffold: string) => w(file, r[file]!.block!, r[file]!.content, scaffold);
  await matchOverviewLede(join(layout.bank, "00-overview.md"), opts.rulesMode ?? "full");
  await block("00-overview.md", seedOverview(projectName, iv, opts.seed ?? false, opts.rulesMode ?? "full"));
  await block("01-architecture.md", seedArchitecture(iv, opts.seed ?? false));
  await block("02-stack.md", scaffoldOf("Stack", "Languages, frameworks, versions and infrastructure. Generated; edit the manifests instead."));
  await block("03-conventions.md", scaffoldOf("Conventions", "How code is written here. The tools below are the source of truth; this file only records which ones govern the repo."));
  await block("04-decisions.md", scaffoldDecisions());
  await block("07-project-brief.md", scaffoldOf("Project brief", "Scanned facts are regenerated. Human or agent notes belong outside the generated block."));
  await block("08-system-patterns.md", scaffoldOf("System patterns", "Routes, data, jobs, services, and diagrams proved from repository files."));
  await block("09-active-context.md", scaffoldOf("Active context and progress", "Current repository state. No reason is inferred from activity."));
  await block("10-security.md", scaffoldOf("Security", "Review pointers from dependencies and code signatures. These are facts and flags, not verdicts."));
  await block("11-product-context.md", narrativeScaffold("Product context", ["Who uses this and what problem do they have?", "What are the key user flows?", "What outcomes and constraints define success?"]));
  await block("12-progress.md", narrativeScaffold("Active work and next steps", ["What is in progress now?", "What should happen next, and why?", "What is blocked or deliberately deferred?"]));
  await block("13-errors.md", narrativeScaffold("Errors and pitfalls", ["What failed, how did it present, and what fixed it?", "What should future work avoid or verify?"]));
  for (const { file, name } of featureGroups(scan)) {
    await w(file, r[file]!.block!, r[file]!.content, narrativeScaffold(`Feature: ${inline(name)}`,["What user need does this feature serve?", "What invariants and edge cases matter?"]));
  }

  // Fully curated: seeded once, then left alone forever.
  if (opts.seed) {
    await writeOnce(join(layout.bank, "05-glossary.md"), seedGlossary(iv));
    await writeOnce(join(layout.bank, "06-gotchas.md"), seedGotchas(iv, mined));
  }
  written.push(join(layout.bank, "05-glossary.md"), join(layout.bank, "06-gotchas.md"));

  for (const file of WHOLE_FILES) if (r[file]) await whole(file, r[file]!.content);
  await w("memory-index.md", "memory-index", await memoryIndex(layout, opts.rulesMode ?? "full"), scaffoldOf("Memory index", "Load detailed files only when the task needs them."));
  return written;
}

/** One section's generated output: the managed block's body (`block`
 *  names it) for Markdown, the whole file for a diagram. */
export type Rendered = { block?: string; content: string };

/** Every generated section, keyed as in sources.json, rendered in memory.
 *  writeBank writes exactly this, so the freshness check can render the
 *  same thing and compare without touching the bank. */
export async function renderSections(layout: Layout, scan: Scan, mined: Mined, projectName = ""): Promise<Record<string, Rendered>> {
  // upsert trims block bodies, so the rendered body is trimmed the same way.
  const b = (block: string, content: string): Rendered => ({ block, content: content.trim() });
  const out: Record<string, Rendered> = {
    "00-overview.md": b("overview", overview(scan, mined, projectName, layout.storePath)),
    "01-architecture.md": b("architecture", architecture(scan, mined)),
    "02-stack.md": b("stack", safe(stack(scan))),
    "03-conventions.md": b("conventions", conventionsDoc(scan, mined)),
    "04-decisions.md": b("decisions-header", decisionsHeader()),
    "07-project-brief.md": b("project-brief", safe(projectBrief(scan))),
    "08-system-patterns.md": b("system-patterns", safe(systemPatterns(scan))),
    "09-active-context.md": b("active-context", safe(await activeContext(layout, scan, mined))),
    "10-security.md": b("security", safe(security(scan))),
    "11-product-context.md": b("product-context", safe(productContext(scan))),
    "12-progress.md": b("progress", safe(progress(scan))),
    "13-errors.md": b("errors", "No scanned pitfalls. Task entries may append durable incidents and traps below this block."),
    "flow.mmd": { content: flowchart(scan) },
    "er.mmd": { content: erDiagram(scan.details.models) },
  };
  // The marker is named after the file, never the raw route segment, which
  // could carry `-->` or a newline into the marker itself.
  for (const { file, routes } of featureGroups(scan)) out[file] = b(`feature:${file.slice("features/".length, -".md".length)}`, `## Detected routes\n\n${facts(routes)}`);
  const routeDiagram = routeFlow(scan);
  if (routeDiagram) out["request-flow.mmd"] = { content: routeDiagram };
  const packageDiagram = packageFlow(scan);
  if (packageDiagram) out["packages.mmd"] = { content: packageDiagram };
  return out;
}

function mermaidId(value: string): string { return `n${Math.abs([...value].reduce((n, c) => (n * 31 + c.charCodeAt(0)) | 0, 7))}`; }

function routeFlow(scan: Scan): string {
  if (!scan.details.routes.length) return "";
  const lines = ["flowchart LR", "  %% Best-effort static view; dynamic registrations and runtime middleware may be missing."];
  const groups = new Map<string, typeof scan.details.routes>();
  for (const route of scan.details.routes.slice(0, 24)) {
    const key = routeArea(route);
    const found = groups.get(key) ?? []; found.push(route); groups.set(key, found);
  }
  for (const [group, routes] of groups) {
    const gid = mermaidId(`group-${group}`); lines.push(`  ${gid}["${label(group)} routes"]`);
    for (const route of routes.slice(0, 6)) {
      const source = route.source.split(" mounts ").at(-1)!;
      const sid = mermaidId(source); lines.push(`  ${gid} --> ${sid}["${label(source)}"]`);
      const imports = scan.graph.files.find((f) => f.file.split("\\").join("/") === source)?.imports.filter((x) => x.startsWith(".")).slice(0, 4) ?? [];
      for (const item of imports) lines.push(`  ${sid} --> ${mermaidId(source + item)}["${label(item)}"]`);
    }
  }
  for (const mount of scan.details.routeMounts.slice(0, 12)) {
    lines.push(`  ${mermaidId(mount.source)}["${label(mount.source)}"]`);
    lines.push(`  ${mermaidId(mount.source)} -->|"mount ${label(mount.prefix)}"| ${mermaidId(mount.target)}["${label(mount.target)}"]`);
  }
  return `${lines.join("\n")}\n`;
}

function packageFlow(scan: Scan): string {
  if (scan.details.packages.length < 2) return "";
  const lines = ["flowchart TD"];
  for (const p of scan.details.packages.slice(0, 20)) lines.push(`  ${mermaidId(p.path)}["${label(p.name)}<br/>${label(p.path)}"]`);
  for (const p of scan.details.packages.slice(0, 20)) for (const dep of p.dependencies) {
    const target = scan.details.packages.find((x) => x.name === dep);
    if (target) lines.push(`  ${mermaidId(p.path)} --> ${mermaidId(target.path)}`);
  }
  return `${lines.join("\n")}\n`;
}

function narrativeScaffold(title: string, prompts: string[]): string {
  return `# ${title}\n\nScanned facts are inside the managed block. Replace each prompt below with code-backed narrative. Mark uncertain statements \`inferred\`.\n\n${prompts.map((p) => `## ${p}\n\n${TODO}\n_Agent: fill this from the code and task history; mark inferred claims._`).join("\n\n")}\n\n`;
}

function productContext(scan: Scan): string {
  return `## Evidence to start from\n\n${scan.details.project.purpose ? fact(scan.details.project.purpose) : "_No README purpose detected._"}\n\nDetected routes:\n\n${facts(scan.details.routes.slice(0, 12))}`;
}

function progress(scan: Scan): string {
  const markers = Object.entries(scan.details.todos).map(([area, count]) => `- ${inline(area)}: ${count} TODO/FIXME`).join("\n");
  return markers || "_No open work markers detected._";
}

/** The feature area a route belongs to: its first literal path segment.
 *  Parameters (`:id`, `{id}`, `[id]`, `<id>`, `*`) name no area. */
function routeArea(route: { value: string }): string {
  const path = route.value.split(/\s+/)[1] ?? "/";
  return path.split("/").find((part) => part && !/^[:{[<*]/.test(part)) ?? "root";
}

/** Route groups and the feature file each one is written to, keyed the
 *  same way sources.json records them. */
export function featureGroups(scan: Scan): { file: string; name: string; routes: typeof scan.details.routes }[] {
  const groups = new Map<string, typeof scan.details.routes>();
  for (const route of scan.details.routes) {
    const key = routeArea(route);
    const found = groups.get(key) ?? [];
    found.push(route);
    groups.set(key, found);
  }
  // A file name never starts with "-", which would read as a flag to tools.
  const fileName = (name: string) => name.replace(/[^a-z0-9-]/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "root";
  const selected = [...groups].slice(0, 20);
  const counts = new Map<string, number>();
  for (const [name] of selected) counts.set(fileName(name), (counts.get(fileName(name)) ?? 0) + 1);
  const used = new Set<string>();
  return selected.map(([name, routes]) => {
    const base = fileName(name);
    let stem = base;
    if ((counts.get(base) ?? 0) > 1) {
      let hash = 0x811c9dc5;
      for (const byte of new TextEncoder().encode(name)) hash = Math.imul(hash ^ byte, 0x01000193);
      stem = `${base}-${(hash >>> 0).toString(16).padStart(8, "0").slice(0, 6)}`;
    }
    const first = stem;
    for (let suffix = 2; used.has(stem); suffix += 1) stem = `${first}-${suffix}`;
    used.add(stem);
    return { file: `features/${stem}.md`, name, routes };
  });
}

const safe = (value: string) => redact(value, { entropyWarning: false }).text;
/** A scanned value as a code span. Every repository string goes through
 *  this, inline() or cell() before it reaches the bank. */
const code = (value: string) => `\`${inline(value)}\``;
const fact = (x: { value: string; source: string; inferred?: boolean }) => `- ${inline(x.value)} _[${x.inferred ? "inferred from" : "source"}: ${code(x.source)}]_`;
const facts = (xs: { value: string; source: string; inferred?: boolean }[]) => xs.length ? xs.map(fact).join("\n") : "_Nothing detected._";

function projectBrief(scan: Scan): string {
  const d = scan.details;
  return `## Identity\n\n${fact(d.project.name)}\n${d.project.description ? fact(d.project.description) : ""}\n${d.project.purpose ? fact(d.project.purpose) : ""}\n\n## Structure map\n\n${facts(d.structure)}\n\n## Entry points\n\n${bullets([...d.entrypoints.map((x) => `${code(x.value)} _[source: ${code(x.source)}]_`), ...scan.graph.entrypoints.map((x) => `${code(x)} _[source: file path]_`)])}\n\n## Monorepo packages and apps\n\n${bullets(scan.workspaces.map((x) => `${code(x)} _[source: workspace manifest]_`))}`;
}

function systemPatterns(scan: Scan): string {
  const d = scan.details;
  const serviceFacts = [...d.services];
  for (const stack of scan.stacks) for (const dep of stack.deps) {
    if (/(redis|amqp|bull|kafka|sqs|stripe|aws|sendgrid|twilio|firebase|supabase|fastapi|flask|spring)/i.test(dep.name)) serviceFacts.push({ value: dep.name, source: stack.manifest });
  }
  const models = d.models.length ? d.models.map((m) => `### ${inline(m.name)}\n\n${m.fields.map((f) => `- ${code(f)}`).join("\n")}\n\n_Source: detected model definition._`).join("\n\n") : "_No data models detected._";
  const migrations = d.migrations.map((m) => `- ${m.tool}: ${m.count}, latest ${code(m.latest)} _[source: ${code(m.source)}]_`).join("\n") || "_No migrations detected._";
  const packages = d.packages.map((p) => `- ${code(p.path)} (${inline(p.name)}): scripts ${inline(p.scripts.join(", ")) || "none"}; dependencies ${inline(p.dependencies.join(", ")) || "none"}`).join("\n") || "_No workspace packages detected._";
  return `## HTTP routes\n\n${facts(d.routes)}\n\n## Data models\n\n${models}\n\n## Schema contracts\n\n${facts(d.schemas)}\n\n## Migration history\n\n${migrations}\n\n## Queues and jobs\n\n${facts(d.jobs)}\n\n## Feature flags\n\n${facts(d.featureFlags)}\n\n## Workspace packages\n\n${packages}\n\n## External services and frameworks\n\n${facts(serviceFacts)}\n\n## Module flow\n\n\`\`\`mermaid\n${flowchart(scan).replace(/^%%.*\n/, "")}\`\`\`\n\n## Entity relationships\n\n\`\`\`mermaid\n${erDiagram(d.models)}\`\`\``;
}

async function activeContext(layout: Layout, scan: Scan, mined: Mined): Promise<string> {
  const branch = await currentBranch();
  const todo = Object.entries(scan.details.todos).sort((a, b) => b[1] - a[1]).map(([area, n]) => `- ${code(area)}: ${n}`).join("\n") || "_No TODO or FIXME markers detected._";
  let logs: string[] = [];
  try { logs = (await Array.fromAsync(new Bun.Glob("*.md").scan({ cwd: layout.hot }))).sort().slice(-8); } catch { /* absent on first init */ }
  // The mining window is not an age; the newest commit's date is.
  const age = relativeTime(mined.newest);
  const source = age ? `git history, newest commit ${age}` : "git history";
  const hot = mined.churn.slice(0, 10).map((x) => `- ${code(x.path)}: ${x.commits} commits _[source: ${source}]_`).join("\n") || "_No git activity detected._";
  return `## Current branch\n\n- ${code(branch)} _[source: git]_\n\n## Open work markers\n\n${todo}\n\n## Recent task logs\n\n${bullets(logs.map((x) => `${code(x)} _[source: ${layout.storePath}/logs/hot]_`))}\n\n## Activity\n\n${hot}\n\nContributors: ${mined.authors.length} named contributors in the scanned history. _[source: git author names; emails excluded]_\n\nRecent commit subjects:\n\n${bullets(mined.messageStyle.sampleSubjects.map((x) => `${code(x)} _[source: git log]_`))}`;
}

function security(scan: Scan): string {
  return `## Configuration names\n\nValues are never copied.\n\n${facts(scan.details.env)}\n\n## Review pointers\n\n${facts(scan.details.security)}\n\n## CI and infrastructure\n\n${facts([...scan.details.ci, ...scan.details.infra])}`;
}

async function memoryIndex(layout: Layout, mode: RulesMode): Promise<string> {
  let names: string[] = [];
  try { names = (await Array.fromAsync(new Bun.Glob("**/*.{md,mmd}").scan({ cwd: layout.bank }))).sort().filter((x) => x !== "memory-index.md"); } catch { /* first write */ }
  const summaries: Record<string, string> = { "00-overview.md": mode === "lean" ? "Operating rules and repository shape. Read it first." : "Always-loaded operating rules and repository shape.", "01-architecture.md": "Module map, entry points, ownership, and activity.", "02-stack.md": "Languages, runtimes, dependencies, scripts, CI, and infrastructure.", "03-conventions.md": "Formatting, linting, type, and commit conventions.", "04-decisions.md": "Permanent ADRs promoted from durable task logs.", "05-glossary.md": "Human-written domain vocabulary.", "06-gotchas.md": "Human-written landmines and deployment notes.", "07-project-brief.md": "Purpose, repository structure, entry points, and workspaces.", "08-system-patterns.md": "Routes, models, jobs, services, contracts, migrations, and diagrams.", "09-active-context.md": "Branch, TODOs, recent task logs, and git activity.", "10-security.md": "Environment names and code areas needing security review.", "11-product-context.md": "Users, problems, key flows, success criteria, and scanned evidence.", "12-progress.md": "Current work, next steps, blockers, and open markers.", "13-errors.md": "Durable failures, fixes, and pitfalls for future changes.", "flow.mmd": "Capped module dependency graph.", "er.mmd": "Capped detected-model entity relationship diagram.", "request-flow.mmd": "Capped HTTP route-group to imported-module flows.", "packages.mmd": "Workspace package and app dependency graph." };
  const rows: string[] = [];
  for (const name of names) { const body = await Bun.file(join(layout.bank, name)).text(); const summary = summaries[name] ?? (name.startsWith("features/") ? "Detected routes and narrative for one feature area." : "Repository memory."); rows.push(`| \`${cell(name)}\` | ${summary} | ~${Math.ceil(body.length / 4)} |`); }
  const always = await Bun.file(join(layout.bank, "00-overview.md")).text();
  const loaded = mode === "lean"
    ? `Nothing here is imported automatically. Start with \`00-overview.md\`, currently ~${Math.ceil(always.length / 4)} tokens; everything below is on demand.`
    : `Only \`00-overview.md\` is imported automatically. Its current estimate is ~${Math.ceil(always.length / 4)} tokens. Everything below is on demand.`;
  return `## Loading budget\n\n${loaded}\n\n| File | Summary | Estimated tokens |\n|---|---|---:|\n${rows.join("\n")}`;
}

async function writeOnce(path: string, content: string) {
  if (await Bun.file(path).exists()) return;
  await atomicWrite(path, content);
}

/* ---------------------------------------------------------------- */

function scaffoldOf(title: string, lede: string) {
  return `# ${title}\n\n${lede}\n\n`;
}

/** The overview's opening line depends on whether the rules import it. */
const OVERVIEW_LEDE: Record<RulesMode, string> = {
  full: "This file is imported into your agent rules, so it is the one page every\nagent session reads before touching code. Keep it short enough to stay read.",
  lean: "Your agent rules do not import this file (lean rules); they point agents at\nthe memory index, which says to start here. Keep it short enough to stay read.",
};

/** Swap the other mode's lede for this one. Only fieldbook's own exact
 *  wording is replaced; a lede someone rewrote is theirs. */
async function matchOverviewLede(path: string, mode: RulesMode): Promise<void> {
  const f = Bun.file(path);
  if (!(await f.exists())) return;
  const text = await f.text();
  const other = OVERVIEW_LEDE[mode === "lean" ? "full" : "lean"];
  if (text.includes(other)) await atomicWrite(path, text.replace(other, () => OVERVIEW_LEDE[mode]));
}

function seedOverview(name: string, iv: Interview, seed: boolean, mode: RulesMode) {
  const head = `# ${inline(name)}\n\n${OVERVIEW_LEDE[mode]}\n\n`;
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
    lines.push(`## Churn`, ``, `${code(churny.path)} has ${churny.commits} commits in the last year, more than`, `anywhere else. High churn is either the heart of the product or an area`, `that keeps being got wrong. Worth knowing which.`, ``);
  }
  if (lines.length <= 5) lines.push(TODO, ``);
  return lines.join("\n");
}
function scaffoldDecisions() {
  return `# Decisions\n\nArchitecture decision records. Entries arrive here two ways: written by\nhand, or promoted out of an expiring task log. Promotion is the point of\nthe retention system.\n\n`;
}

function overview(scan: Scan, mined: Mined, name: string, store: string): string {
  const langs = Object.entries(scan.graph.languages)
    .filter(([l]) => !["Markdown", "YAML"].includes(l))
    .sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l]) => l).join(", ");
  const mods = scan.graph.modules.slice(0, 6).map((m) => code(m.name)).join(", ");

  return `## Shape of the code

${langs ? `Mostly ${langs}.` : ""} ${scan.fileCount} files scanned${mods ? `, organised into ${mods}` : ""}.
${mined.commits ? `${mined.commits} commits in the last 90 days.` : "No commit history mined yet."}
Full module map in \`01-architecture.md\`.

## How to record your work

After making a change, append a task entry to \`${store}/logs/hot/\`.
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
what you rejected and why. The flag keeps the entry hot until someone
chooses whether to promote it into this bank.

If anything you learn contradicts this bank, update the bank.`;
}

function architecture(scan: Scan, mined: Mined): string {
  const rows = scan.graph.modules.slice(0, 20).map((m) => {
    const deps = m.dependsOn.length ? m.dependsOn.map((d) => `\`${cell(d)}\``).join(", ") : "-";
    const churn = mined.churn.find((c) => c.path === m.name)?.commits ?? 0;
    return `| \`${cell(m.name)}\` | ${m.files} | ${deps} | ${m.dependedOnBy} | ${churn} |`;
  }).join("\n");

  const hot = mined.churn.slice(0, 5).map((c) => `${code(c.path)} (${c.commits})`).join(", ");
  const owners = mined.owners.slice(0, 8).map((o) => `| \`${cell(o.path)}\` | ${cell(o.author)} | ${o.share}% |`).join("\n");

  return `## Module map

| Module | Files | Depends on | Depended on by | Commits |
|---|---:|---|---:|---:|
${rows || "| _no modules detected_ | | | | |"}

${scan.graph.entrypoints.length ? `**Entry points:** ${scan.graph.entrypoints.map(code).join(", ")}` : ""}

${hot ? `**Where the work happens:** ${hot}. Churn is the honest signal for which parts of this repo are actually alive.` : ""}

${owners ? `## Who to ask\n\n| Area | Most commits | Share |\n|---|---|---:|\n${owners}` : ""}

${scan.workspaces.length ? `## Workspaces\n\nThis is a monorepo: ${scan.workspaces.map(code).join(", ")}.\nv1 keeps one bank at the repository root. Per-package banks are a later change.` : ""}

${scan.graph.envVars.length ? `## Environment\n\n${bullets(scan.graph.envVars.slice(0, 30).map(code))}` : ""}`;
}

function stack(scan: Scan): string {
  if (!scan.stacks.length) return `_No manifests detected._`;
  const parts = scan.stacks.map((s) => {
    const top = s.deps.filter((d) => !d.dev).slice(0, 14).map((d) => code(`${d.name}@${d.version}`)).join(", ");
    const dev = s.deps.filter((d) => d.dev).slice(0, 10).map((d) => code(d.name)).join(", ");
    const scripts = Object.entries(s.scripts).slice(0, 12).map(([k, v]) => `| \`${cell(k)}\` | \`${cell(String(v))}\` |`).join("\n");
    const grouped = Object.entries(Object.groupBy(s.deps, (d) => dependencyRole(d.name)))
      .map(([role, ds]) => `- **${role}:** ${ds!.slice(0, 12).map((d) => code(d.name)).join(", ")}`).join("\n");
    return `### ${s.ecosystem}

Declared in \`${s.manifest}\`${s.name ? ` as ${code(s.name)}` : ""}${s.runtimeVersion ? `, ${inline(String(s.runtimeVersion))}` : ""}.

${top ? `**Runtime dependencies:** ${top}` : ""}
${dev ? `\n**Development:** ${dev}` : ""}

${grouped ? `**Dependencies by role:**\n\n${grouped}` : ""}

${scripts ? `| Script | Runs |\n|---|---|\n${scripts}` : ""}`;
  });
  const extra = `## Testing\n\n${facts(scan.details.testing)}\n\n## CI workflows\n\n${facts(scan.details.ci)}\n\n## Containers and infrastructure\n\n${facts(scan.details.infra)}`;
  return `${parts.join("\n\n")}\n\n${extra}`;
}

function dependencyRole(name: string): string {
  if (/(express|fastify|next|fastapi|flask|spring|nest)/i.test(name)) return "web";
  if (/(prisma|sequelize|typeorm|sqlalchemy|mongoose|postgres|mysql|redis)/i.test(name)) return "data";
  if (/(jest|vitest|mocha|pytest|playwright|cypress|testing)/i.test(name)) return "testing";
  if (/(eslint|prettier|ruff|typescript|types)/i.test(name)) return "tooling";
  if (/(auth|passport|jose|jwt|bcrypt|argon)/i.test(name)) return "authentication";
  if (/(bull|queue|kafka|amqp)/i.test(name)) return "messaging";
  return "other";
}

/** Conventions derived from config files and from patterns across commit
 *  subjects. Individual subjects are activity, not conventions, so they
 *  appear in 09-active-context.md instead. */
function conventionsDoc(scan: Scan, mined: Mined): string {
  const tools = scan.conventions.map((c) => {
    const notes = c.notes.length ? `: ${inline(c.notes.join("; "))}` : "";
    return `- **${c.tool}** via \`${c.file}\`${notes}`;
  }).join("\n");

  const style = mined.messageStyle;
  const commitNote = style.conventional
    ? `Commits follow Conventional Commits. Most used: ${style.prefixes.slice(0, 6).map((p) => code(p.prefix)).join(", ")}.`
    : style.prefixes.length
      ? `Commit subjects commonly start with ${style.prefixes.slice(0, 5).map((p) => code(p.prefix)).join(", ")}.`
      : `No consistent commit message convention detected.`;

  return `## Tooling

${tools || "_No linter or formatter config detected._"}

These files are the source of truth. Read them rather than trusting a
summary here, which is why this section stays a list of pointers.

## Commit messages

${commitNote}`;
}

function decisionsHeader(): string {
  return `Records below are append-only. Each one carries a status and, where it
came from a task log, a pointer back to the task it was promoted from.

Format: \`### ADR-NNN: title\`, then status, then the decision and what
was rejected. Do not delete records. Supersede them with a new one and
mark the old one superseded.`;
}

function flowchart(scan: Scan): string {
  const mods = scan.graph.modules.slice(0, 14);
  const idOf = new Map<string, string>();
  mods.forEach((m, i) => idOf.set(m.name, `m${i}`));
  const nodes = mods.map((m) => `  ${idOf.get(m.name)}["${label(m.name)}<br/><small>${m.files} files</small>"]`);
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

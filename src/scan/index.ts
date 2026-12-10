/** Orchestrates the static scan. Everything here is exact and needs no
 *  model: stack and versions from manifests, the module map from the
 *  import graph, conventions from config files. */
import { Glob } from "bun";
import { join, relative } from "node:path";
import * as manifests from "./manifests.ts";
import * as imports from "./imports.ts";
import * as conventions from "./conventions.ts";
import { scanDetails, type Details } from "./details.ts";
import type { Config } from "../config.ts";
import { STORE } from "../paths.ts";
import { TARGETS } from "../rules/inject.ts";

export type Scan = {
  root: string;
  fileCount: number;
  stacks: manifests.Stack[];
  workspaces: string[];
  graph: imports.Graph;
  conventions: conventions.Convention[];
  details: Details;
  scannedAt: string;
  sourceFiles: string[];
};

const AGENT_FILES = new Set(["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md"]);
// .harness/ belongs to the engine that hosts fieldbook, the way .claude/
// belongs to Claude Code: it holds that engine's context, never project code.
const HOST_PATHS = [".harness"];
const AGENT_PATHS = [...new Set([...TARGETS.flatMap((t) => [t.file, ...t.signals]), ...HOST_PATHS].map((p) => p.replace(/\/$/, "")))];

/** Agent instructions and agent tool folders describe the code; they are
 *  not the code. fieldbook writes some of them (and .gitignore) itself,
 *  and a tool that hosts fieldbook writes more right after init. Counting
 *  them left a fresh bank stale, and made every edit to agent rules look
 *  like a change to the architecture. Only the store itself and the named
 *  agent and host paths (at the repository root) are skipped: a store
 *  nested in a folder such as .github shares it with real inputs
 *  (workflows, config) that must stay visible. */
export function isAgentContext(rel: string, store = STORE): boolean {
  if (AGENT_FILES.has(rel.slice(rel.lastIndexOf("/") + 1)) || rel === ".gitignore") return true;
  if (AGENT_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`))) return true;
  return rel.startsWith(`${store}/`);
}

/** The store is fieldbook's output, never its input. The default store is
 *  skipped as well, so a leftover copy is not scanned as project code. */
export async function walk(root: string, cfg: Config, store = STORE): Promise<string[]> {
  const glob = new Glob("**/*");
  const out: string[] = [];
  const ignore = cfg.scan.ignore.map((p) => new Glob(p));
  for await (const found of glob.scan({ cwd: root, onlyFiles: true, dot: true })) {
    const rel = found.split("\\").join("/");
    if (rel === ".git" || rel.startsWith(".git/") || rel.startsWith(`${store}/`) || rel.startsWith(`${STORE}/`) || isAgentContext(rel, store)) continue;
    if (ignore.some((g) => g.match(rel))) continue;
    out.push(join(root, found));
    if (out.length >= cfg.scan.max_files) break;
  }
  return out;
}

export async function run(root: string, cfg: Config, store = STORE): Promise<Scan> {
  const files = await walk(root, cfg, store);
  const [stacks, ws, graph, convs, details] = await Promise.all([
    manifests.detect(root),
    manifests.workspaces(root),
    imports.build(root, files),
    conventions.detect(root),
    scanDetails(root, files),
  ]);
  return {
    root,
    fileCount: files.length,
    stacks,
    workspaces: ws,
    graph,
    conventions: convs,
    details,
    scannedAt: new Date().toISOString(),
    sourceFiles: files.map((file) => relative(root, file).split("\\").join("/")),
  };
}

/** Size band, used to pick interview depth. */
export function sizeOf(scan: Scan): "small" | "large" {
  const code = Object.entries(scan.graph.languages)
    .filter(([l]) => !["Markdown", "YAML", "CSS", "HTML"].includes(l))
    .reduce((n, [, c]) => n + c, 0);
  return code > 250 || scan.workspaces.length > 0 || scan.graph.modules.length > 12 ? "large" : "small";
}

export { relative };

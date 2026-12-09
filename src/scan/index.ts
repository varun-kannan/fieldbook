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

export type Scan = {
  root: string;
  fileCount: number;
  stacks: manifests.Stack[];
  workspaces: string[];
  graph: imports.Graph;
  conventions: conventions.Convention[];
  details: Details;
  scannedAt: string;
};

export async function walk(root: string, cfg: Config): Promise<string[]> {
  const glob = new Glob("**/*");
  const out: string[] = [];
  const ignore = cfg.scan.ignore.map((p) => new Glob(p));
  for await (const rel of glob.scan({ cwd: root, onlyFiles: true, dot: true })) {
    if (rel.startsWith(".fieldbook/")) continue;
    if (ignore.some((g) => g.match(rel))) continue;
    out.push(join(root, rel));
    if (out.length >= cfg.scan.max_files) break;
  }
  return out;
}

export async function run(root: string, cfg: Config): Promise<Scan> {
  const files = await walk(root, cfg);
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

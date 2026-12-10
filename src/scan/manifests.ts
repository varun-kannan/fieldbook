/** Stack detection from manifests. Exact, and needs no model. */
import { join } from "node:path";
import { parseToml, stringOf, tableOf, type TomlTable } from "./toml.ts";
import { isRepoFile, readInRepo } from "../util/fs.ts";

export type Dep = { name: string; version: string; dev: boolean };
export type Stack = {
  ecosystem: string;
  manifest: string;
  name?: string;
  runtimeVersion?: string;
  deps: Dep[];
  scripts: Record<string, string>;
};

// Manifests are read only as regular files inside the repository, never
// through a link, and only up to a size no real manifest reaches.
async function readJSON(root: string, name: string): Promise<Record<string, unknown> | null> {
  const text = await readInRepo(root, join(root, name));
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
const readText = (root: string, name: string) => readInRepo(root, join(root, name));
const isFile = (root: string, name: string) => isRepoFile(root, join(root, name));

// Dependency names end up in the bank as facts. A manifest key can be any
// string, including a sentence addressed to an agent, so only names each
// registry would accept are kept.
const NAME = {
  npm: /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/,
  // PEP 508: letters, digits, ".", "_", "-", starting and ending alphanumeric.
  python: /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/,
  // Go module paths: slash-separated elements of letters, digits and "._~-".
  go: /^[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9._~-]+)*$/,
  ruby: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
} as const;
const valid = (kind: keyof typeof NAME) => (d: Dep) => d.name.length <= 214 && NAME[kind].test(d.name);

const depsFrom = (o: unknown, dev: boolean): Dep[] =>
  o && typeof o === "object"
    ? Object.entries(o as Record<string, string>).map(([name, version]) => ({ name, version: String(version), dev }))
    : [];

export type PythonProject = {
  /** "project" for PEP 621, "tool.poetry" for Poetry, "" when neither. */
  table: "project" | "tool.poetry" | "";
  name?: string; description?: string; requiresPython?: string;
  deps: Dep[]; scripts: Record<string, string>;
};

/** What a pyproject.toml declares, from [project] (PEP 621) or else
 *  [tool.poetry]. A file that does not parse declares nothing. */
export function pythonProject(text: string): PythonProject {
  let doc: TomlTable;
  try { doc = parseToml(text); } catch { return { table: "", deps: [], scripts: {} }; }
  const table = tableOf(doc, "project") ? "project" : tableOf(doc, "tool", "poetry") ? "tool.poetry" : "";
  const path = table ? table.split(".") : [];
  const strings = (t: TomlTable | undefined) => Object.fromEntries(Object.entries(t ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  const deps: Dep[] = [];
  if (table === "project") {
    const list = tableOf(doc, "project")!.dependencies;
    for (const spec of Array.isArray(list) ? list : []) {
      if (typeof spec !== "string") continue;
      const m = /^\s*([A-Za-z0-9_.-]+)(.*)$/.exec(spec);
      if (m) deps.push({ name: m[1]!, version: m[2]!.trim() || "*", dev: false });
    }
  } else if (table === "tool.poetry") {
    for (const [name, v] of Object.entries(tableOf(doc, "tool", "poetry", "dependencies") ?? {})) {
      if (name === "python") continue;
      const version = typeof v === "string" ? v : typeof v === "object" && !Array.isArray(v) && typeof v.version === "string" ? v.version : "*";
      deps.push({ name, version, dev: false });
    }
  }
  return {
    table,
    name: table ? stringOf(doc, ...path, "name") : undefined,
    deps: deps.filter(valid("python")),
    description: table ? stringOf(doc, ...path, "description") : undefined,
    requiresPython: stringOf(doc, "project", "requires-python") ?? stringOf(doc, "tool", "poetry", "dependencies", "python"),
    scripts: table ? strings(tableOf(doc, ...path, "scripts")) : {},
  };
}

export async function detect(root: string): Promise<Stack[]> {
  const out: Stack[] = [];

  const pkg = await readJSON(root, "package.json");
  if (pkg) {
    const engines = (pkg.engines ?? {}) as Record<string, string>;
    out.push({
      ecosystem: engines.bun ? "bun" : pkg.type === "module" ? "node (esm)" : "node",
      manifest: "package.json",
      name: typeof pkg.name === "string" ? pkg.name : undefined,
      runtimeVersion: engines.bun ?? engines.node,
      deps: [...depsFrom(pkg.dependencies, false), ...depsFrom(pkg.devDependencies, true)].filter(valid("npm")),
      scripts: (pkg.scripts ?? {}) as Record<string, string>,
    });
  }

  const deno = (await readJSON(root, "deno.json")) ?? (await readJSON(root, "deno.jsonc"));
  if (deno) out.push({ ecosystem: "deno", manifest: "deno.json", deps: depsFrom(deno.imports, false), scripts: (deno.tasks ?? {}) as Record<string, string> });

  const gomod = await readText(root, "go.mod");
  if (gomod) {
    const mod = /^module\s+(\S+)/m.exec(gomod)?.[1];
    const ver = /^go\s+(\S+)/m.exec(gomod)?.[1];
    const deps: Dep[] = [];
    for (const m of gomod.matchAll(/^\s+(\S+)\s+(v\S+)/gm)) deps.push({ name: m[1] ?? "", version: m[2] ?? "", dev: false });
    out.push({ ecosystem: "go", manifest: "go.mod", name: mod, runtimeVersion: ver, deps: deps.filter(valid("go")), scripts: {} });
  }

  const cargo = await readText(root, "Cargo.toml");
  if (cargo) {
    // Every pattern stays on one line (TOML inline tables are one line), so
    // an unclosed `{` or `"` cannot make each line rescan the rest of the file.
    const name = /^[ \t]*name[ \t]*=[ \t]*"([^"\n]+)"/m.exec(cargo)?.[1];
    const edition = /^[ \t]*edition[ \t]*=[ \t]*"([^"\n]+)"/m.exec(cargo)?.[1];
    const deps: Dep[] = [];
    const block = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(cargo)?.[1] ?? "";
    for (const m of block.matchAll(/^[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*(?:"([^"\n]+)"|\{[^}\n]*version[ \t]*=[ \t]*"([^"\n]+)")/gm)) {
      deps.push({ name: m[1] ?? "", version: m[2] ?? m[3] ?? "*", dev: false });
    }
    out.push({ ecosystem: "rust", manifest: "Cargo.toml", name, runtimeVersion: edition && `edition ${edition}`, deps, scripts: {} });
  }

  const pyproject = await readText(root, "pyproject.toml");
  if (pyproject) {
    const py = pythonProject(pyproject);
    out.push({ ecosystem: "python", manifest: "pyproject.toml", name: py.name, runtimeVersion: py.requiresPython, deps: py.deps, scripts: py.scripts });
  } else {
    const reqs = await readText(root, "requirements.txt");
    if (reqs) {
      // Only a name followed by nothing, a version specifier, extras or
      // an environment marker is a requirement; options (-r, -e), URLs and
      // prose are not.
      const deps = reqs.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
        .map((l) => /^([A-Za-z0-9_.-]+)\s*((?:\[[^\]]*\])?\s*(?:[<>=!~;].*)?)$/.exec(l))
        .filter((m) => m !== null)
        .map((m) => ({ name: m[1]!, version: m[2]!.trim() || "*", dev: false }))
        .filter(valid("python"));
      out.push({ ecosystem: "python", manifest: "requirements.txt", deps, scripts: {} });
    }
  }

  const gemfile = await readText(root, "Gemfile");
  if (gemfile) {
    const deps: Dep[] = [];
    for (const m of gemfile.matchAll(/^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)) deps.push({ name: m[1] ?? "", version: m[2] ?? "*", dev: false });
    out.push({ ecosystem: "ruby", manifest: "Gemfile", deps: deps.filter(valid("ruby")), scripts: {} });
  }

  for (const [file, eco] of [["pom.xml", "java (maven)"], ["build.gradle", "java (gradle)"], ["build.gradle.kts", "kotlin (gradle)"], ["composer.json", "php"], ["mix.exs", "elixir"], ["pubspec.yaml", "dart"]] as const) {
    if (await isFile(root, file)) out.push({ ecosystem: eco, manifest: file, deps: [], scripts: {} });
  }

  return out;
}

/** Workspace roots, used later for monorepo support. Detected now so the
 *  bank can at least say the repo is a monorepo. */
export async function workspaces(root: string): Promise<string[]> {
  const found: string[] = [];
  const pnpm = await readText(root, "pnpm-workspace.yaml");
  if (pnpm) for (const m of pnpm.matchAll(/^\s*-\s*['"]?([^'"\n]+)/gm)) found.push((m[1] ?? "").trim());
  const pkg = await readJSON(root, "package.json");
  const ws = pkg?.workspaces;
  if (Array.isArray(ws)) found.push(...ws.map(String));
  else if (ws && typeof ws === "object" && Array.isArray((ws as Record<string, unknown>).packages)) {
    found.push(...((ws as { packages: string[] }).packages).map(String));
  }
  const gowork = await readText(root, "go.work");
  if (gowork) for (const m of gowork.matchAll(/^\s+(\.\S+)/gm)) found.push(m[1] ?? "");
  if (await isFile(root, "turbo.json")) found.push("(turbo)");
  if (await isFile(root, "nx.json")) found.push("(nx)");
  return [...new Set(found.filter(Boolean))];
}

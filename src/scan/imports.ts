/** The import graph, without tree-sitter.
 *
 *  Tree-sitter's Node bindings are native N-API modules and were the one
 *  unknown in this project that could force a redesign. The only thing
 *  they bought was this graph, and import syntax is the most regular
 *  thing in every mainstream language.
 *
 *  JavaScript and TypeScript go through Bun's own transpiler, which is
 *  exact and already in the binary. Everything else is a narrow regex
 *  over import lines. Tree-sitter can come back later for the languages
 *  that need real parsing; nothing here blocks on it. */
import { relative, dirname, join, extname, sep } from "node:path";

export type FileImports = { file: string; lang: string; imports: string[] };
export type Graph = {
  files: FileImports[];
  languages: Record<string, number>;
  modules: ModuleNode[];
  entrypoints: string[];
  envVars: string[];
};
export type ModuleNode = { name: string; files: number; dependsOn: string[]; dependedOnBy: number };

const JS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const LANG_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".rb": "Ruby", ".java": "Java",
  ".kt": "Kotlin", ".swift": "Swift", ".php": "PHP", ".cs": "C#", ".ex": "Elixir",
  ".exs": "Elixir", ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".hpp": "C++",
  ".sh": "Shell", ".sql": "SQL", ".css": "CSS", ".scss": "CSS", ".html": "HTML",
  ".vue": "Vue", ".svelte": "Svelte", ".md": "Markdown", ".yml": "YAML", ".yaml": "YAML",
};

const RE: Record<string, RegExp[]> = {
  Python: [/^[ \t]*import[ \t]+([A-Za-z_][\w.]*)/gm, /^[ \t]*from[ \t]+(\.*[A-Za-z_][\w.]*|\.+)[ \t]+import[ \t]/gm],
  Go: [/^[ \t]*import[ \t]+"([^"\n]+)"/gm, /^[ \t]+(?:[\w.]+[ \t]+)?"([^"\n]+)"[ \t]*$/gm],
  Rust: [/^[ \t]*(?:pub[ \t]+)?use[ \t]+([A-Za-z_][\w:]*)/gm, /^[ \t]*(?:pub[ \t]+)?mod[ \t]+([A-Za-z_]\w*)[ \t]*;/gm],
  Ruby: [/^[ \t]*require(?:_relative)?[ \t]+['"]([^'"\n]+)['"]/gm],
  Java: [/^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+)[ \t]*;/gm],
  Kotlin: [/^[ \t]*import[ \t]+([\w.]+)/gm],
  PHP: [/^[ \t]*(?:use|require(?:_once)?|include(?:_once)?)[ \t]+['"]?([\w\\/.]+)/gm],
  Elixir: [/^[ \t]*(?:import|alias|use)[ \t]+([A-Z][\w.]*)/gm],
  Swift: [/^[ \t]*import[ \t]+(\w+)/gm],
  "C#": [/^[ \t]*using[ \t]+(?:static[ \t]+)?([\w.]+)[ \t]*;/gm],
};

const ENV_RE = [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  /process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]/g,
  /Bun\.env\.([A-Z][A-Z0-9_]*)/g,
  /os\.environ(?:\.get)?[.[(]\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  /os\.Getenv\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /env::var\(\s*"([A-Z][A-Z0-9_]*)"/g,
];

const ENTRY_HINTS = [
  "src/index", "src/main", "src/cli", "src/app", "src/server",
  "index", "main", "app", "server", "cmd/", "bin/",
];

let transpiler: Bun.Transpiler | null = null;
function scanJS(code: string, loader: "tsx" | "jsx"): string[] {
  transpiler ??= new Bun.Transpiler({ loader: "tsx" });
  try {
    const t = loader === "tsx" ? transpiler : transpiler;
    return t.scanImports(code).map((i) => i.path);
  } catch {
    // A file that fails to parse still yields its obvious imports.
    return [...code.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? "");
  }
}

function scanOther(code: string, lang: string): string[] {
  const pats = RE[lang];
  if (!pats) return [];
  const out: string[] = [];
  for (const re of pats) for (const m of code.matchAll(re)) if (m[1]) out.push(m[1]);
  return out;
}

export function langOf(file: string): string {
  return LANG_BY_EXT[extname(file).toLowerCase()] ?? "";
}

/** Top-level module a file belongs to, used to collapse the file graph
 *  into something a person can read. */
function moduleOf(rel: string): string {
  const parts = rel.split(sep);
  if (parts.length === 1) return "(root)";
  if (parts[0] === "src" || parts[0] === "lib" || parts[0] === "app" || parts[0] === "internal" || parts[0] === "pkg") {
    const name = parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    return /^[A-Za-z0-9._/-]+$/.test(name) && name.length <= 40 ? name : "(other)";
  }
  const name = parts[0] ?? "(root)";
  return /^[A-Za-z0-9._-]+$/.test(name) && name.length <= 40 ? name : "(other)";
}

export async function build(root: string, files: string[]): Promise<Graph> {
  const languages: Record<string, number> = {};
  const out: FileImports[] = [];
  const envVars = new Set<string>();
  const byModule = new Map<string, { files: number; deps: Set<string> }>();
  const known = new Set(files.map((f) => relative(root, f)));

  const isCode = (l: string) => !["Markdown", "YAML", "CSS", "HTML"].includes(l);

  // Count every code file toward its module first. A file with no imports
  // is still part of the module, and counting only importers hides whole
  // leaf directories from the map.
  for (const abs of files) {
    const rel = relative(root, abs);
    const lang = langOf(rel);
    if (!lang || !isCode(lang)) continue;
    const mod = moduleOf(rel);
    const node = byModule.get(mod) ?? { files: 0, deps: new Set<string>() };
    node.files += 1;
    byModule.set(mod, node);
  }

  for (const abs of files) {
    const rel = relative(root, abs);
    const lang = langOf(rel);
    if (!lang) continue;
    languages[lang] = (languages[lang] ?? 0) + 1;
    if (!isCode(lang)) continue;

    let code: string;
    try {
      const f = Bun.file(abs);
      if (f.size > 600_000) continue;
      code = await f.text();
    } catch { continue; }

    for (const re of ENV_RE) for (const m of code.matchAll(re)) if (m[1]) envVars.add(m[1]);

    const ext = extname(rel).toLowerCase();
    const specs = JS.has(ext) ? scanJS(code, "tsx") : scanOther(code, lang);
    if (!specs.length) continue;
    out.push({ file: rel, lang, imports: specs });

    const mod = moduleOf(rel);
    const node = byModule.get(mod) ?? { files: 0, deps: new Set<string>() };
    for (const spec of specs) {
      const target = resolveLocal(root, rel, spec, known);
      if (target) {
        const tm = moduleOf(target);
        if (tm !== mod) node.deps.add(tm);
      }
    }
    byModule.set(mod, node);
  }

  const dependedOn = new Map<string, number>();
  for (const [, node] of byModule) for (const d of node.deps) dependedOn.set(d, (dependedOn.get(d) ?? 0) + 1);

  const modules: ModuleNode[] = [...byModule.entries()]
    .map(([name, n]) => ({ name, files: n.files, dependsOn: [...n.deps].sort(), dependedOnBy: dependedOn.get(name) ?? 0 }))
    .filter((m) => m.files > 0)
    .sort((a, b) => b.files - a.files);

  const entrypoints = [...known]
    .filter((f) => { const base = f.replace(extname(f), ""); return ENTRY_HINTS.some((h) => base === h || base.startsWith(h)); })
    .sort().slice(0, 12);

  return { files: out, languages, modules, entrypoints, envVars: [...envVars].sort() };
}

/** Resolve a relative specifier to a file we actually scanned. Package
 *  specifiers resolve to nothing, which is what we want: they are
 *  dependencies, not internal structure. */
function resolveLocal(root: string, fromRel: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const base = join(dirname(fromRel), spec);
  const candidates = [base, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs"].map((e) => base + e),
    ...["index.ts", "index.tsx", "index.js", "__init__.py"].map((f) => join(base, f))];
  for (const cand of candidates) {
    const norm = cand.split("/").join(sep);
    if (known.has(norm)) return norm;
  }
  return null;
}

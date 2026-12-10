/** Conventions read straight out of config files.
 *
 *  This is deliberately thin. The bank records WHICH tools govern the
 *  repo and the few settings a newcomer trips over. It does not restate
 *  the whole config: prose that duplicates eslint or prettier goes stale
 *  the moment someone edits the real file, and an agent can read the real
 *  file itself. The bank holds what is not derivable from the code. */
import { join } from "node:path";
import { readInRepo } from "../util/fs.ts";

export type Convention = { tool: string; file: string; notes: string[] };

const CONFIGS: [string, string[]][] = [
  ["ESLint", ["eslint.config.js", "eslint.config.mjs", "eslint.config.ts", ".eslintrc", ".eslintrc.json", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.yml"]],
  ["Prettier", [".prettierrc", ".prettierrc.json", ".prettierrc.js", ".prettierrc.yml", "prettier.config.js", "prettier.config.mjs"]],
  ["Biome", ["biome.json", "biome.jsonc"]],
  ["Ruff", ["ruff.toml", ".ruff.toml"]],
  ["Black", [".black.toml"]],
  ["EditorConfig", [".editorconfig"]],
  ["TypeScript", ["tsconfig.json", "tsconfig.base.json"]],
  ["Go vet / lint", [".golangci.yml", ".golangci.yaml"]],
  ["Rustfmt", ["rustfmt.toml", ".rustfmt.toml"]],
  ["Clippy", ["clippy.toml"]],
  ["RuboCop", [".rubocop.yml"]],
  ["Pre-commit", [".pre-commit-config.yaml"]],
  ["Docker", ["Dockerfile", "docker-compose.yml", "compose.yaml"]],
  ["CI", [".github/workflows", ".gitlab-ci.yml", ".circleci/config.yml"]],
];

async function exists(p: string) { 
  if (await Bun.file(p).exists()) return true;
  try { const { stat } = await import("node:fs/promises"); return (await stat(p)).isDirectory(); } catch { return false; }
}

export async function detect(root: string): Promise<Convention[]> {
  const out: Convention[] = [];
  for (const [tool, files] of CONFIGS) {
    for (const f of files) {
      if (!(await exists(join(root, f)))) continue;
      out.push({ tool, file: f, notes: await notesFor(tool, root, join(root, f)) });
      break;
    }
  }
  return out;
}

async function notesFor(tool: string, root: string, path: string): Promise<string[]> {
  const notes: string[] = [];
  // The notes quote the file, so it is read only as a regular file inside
  // the repository; through a link, the tool is still recorded.
  const text = async () => {
    const raw = await readInRepo(root, path);
    if (raw === null) throw new Error("unreadable");
    return raw;
  };
  try {
    if (tool === "TypeScript") {
      const raw = await text();
      const json = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")) as Record<string, unknown>;
      const co = (json.compilerOptions ?? {}) as Record<string, unknown>;
      if (co.strict === true) notes.push("strict mode is on");
      if (co.noUncheckedIndexedAccess === true) notes.push("noUncheckedIndexedAccess is on, so indexing yields `T | undefined`");
      // Only compiler option values TypeScript defines are repeated; any
      // other string is repository prose and stays out of the bank.
      const known = (v: unknown): v is string => typeof v === "string" && /^(?:es\d+|esnext|commonjs|node\d*|nodenext|bundler|preserve)$/i.test(v);
      if (known(co.target)) notes.push(`target ${co.target}`);
      if (known(co.moduleResolution)) notes.push(`module resolution ${co.moduleResolution}`);
    }
    if (tool === "Prettier") {
      const raw = await text();
      const json = JSON.parse(raw) as Record<string, unknown>;
      if (json.semi === false) notes.push("no semicolons");
      if (json.singleQuote === true) notes.push("single quotes");
      if (typeof json.printWidth === "number") notes.push(`print width ${json.printWidth}`);
      if (typeof json.tabWidth === "number") notes.push(`tab width ${json.tabWidth}`);
    }
    if (tool === "EditorConfig") {
      const raw = await text();
      const indent = /indent_style\s*=\s*(\w+)/.exec(raw)?.[1];
      const size = /indent_size\s*=\s*(\w+)/.exec(raw)?.[1];
      if (indent) notes.push(`${indent} indentation${size ? `, width ${size}` : ""}`);
    }
  } catch {
    // Config files are frequently JSON5 or commented. Failing to read the
    // detail is fine; recording that the tool governs the repo is the point.
  }
  return notes;
}

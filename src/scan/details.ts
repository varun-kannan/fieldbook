import { basename, dirname, extname, posix, relative, sep } from "node:path";
import { lstat } from "node:fs/promises";
import { pythonProject } from "./manifests.ts";
import { inline } from "../util/text.ts";

export type SourceFact = { value: string; source: string; inferred?: boolean };
export type Model = { name: string; fields: string[]; relations: string[] };
export type RouteMount = { prefix: string; source: string; target: string };
export type Migration = { tool: string; count: number; latest: string; source: string };
export type PackageSummary = { path: string; name: string; scripts: string[]; dependencies: string[] };
export type Details = {
  project: { name: SourceFact; description?: SourceFact; purpose?: SourceFact };
  /** Entry points a manifest declares, such as console scripts. */
  entrypoints: SourceFact[];
  structure: SourceFact[];
  routes: SourceFact[];
  models: Model[];
  jobs: SourceFact[];
  services: SourceFact[];
  env: SourceFact[];
  testing: SourceFact[];
  ci: SourceFact[];
  infra: SourceFact[];
  security: SourceFact[];
  todos: Record<string, number>;
  migrations: Migration[];
  schemas: SourceFact[];
  featureFlags: SourceFact[];
  packages: PackageSummary[];
  routeMounts: RouteMount[];
};

/** Files past this size are generated or vendored; reading them only
 *  costs memory and regex time. Checked before the read, not after. */
const MAX_BYTES = 600_000;

// A hard link shares its content with a file that may live outside the
// repository, and what is read here is copied into committed bank files.
const text = async (path: string) => {
  try {
    const info = await lstat(path);
    return !info.isFile() || info.nlink > 1 || info.size > MAX_BYTES ? "" : await Bun.file(path).text();
  } catch { return ""; }
};
const json = async (path: string) => JSON.parse(await text(path)) as Record<string, unknown>;

function paragraph(markdown: string): string {
  return markdown.split(/\r?\n\s*\r?\n/).map((p) => p.replace(/^#+\s+.*$/gm, "").replace(/\s+/g, " ").trim())
    .find((p) => p && !p.startsWith("[") && !p.startsWith("<!--") && !p.startsWith("```")) ?? "";
}

/** A route bullet is a method (or "Next.js route") and one plain path.
 *  Anything a framework accepts beyond that, spaces or prose included, is
 *  a string from the repository presented as a fact, so it is dropped; the
 *  value must also come through inline() unchanged, since NBSP and line
 *  separators turn into spaces there. Next.js paths come from file names
 *  and keep their [param] segments. */
function plainRoute(value: string): boolean {
  if (inline(value) !== value) return false;
  const next = /^Next\.js route (\/.*)$/.exec(value);
  if (next) return /^\/[A-Za-z0-9._~:/{}<>*[\]-]*$/.test(next[1]!);
  const m = /^[A-Z]+ (\/.*)$/.exec(value);
  return m !== null && /^\/[A-Za-z0-9._~:/{}<>*-]*$/.test(m[1]!);
}

function add(out: SourceFact[], value: string, source: string, inferred = false) {
  if (value && !out.some((x) => x.value === value && x.source === source)) out.push({ value, source, inferred });
}

const role = (name: string) => {
  const n = name.toLowerCase();
  if (/^(src|lib|app)$/.test(n)) return "application source";
  if (/^(test|tests|spec|__tests__)$/.test(n)) return "tests";
  if (/^(docs|doc)$/.test(n)) return "documentation";
  if (/^(packages|apps|services)$/.test(n)) return "workspace projects";
  if (/^(migrations|prisma|db|database)$/.test(n)) return "database schema and migrations";
  if (/^\.github$/.test(n)) return "GitHub automation";
  return "repository area";
};

/** Local names bound to a module: default and named ES imports, and
 *  CommonJS `require` with or without destructuring. */
function moduleBindings(code: string): Map<string, string> {
  const out = new Map<string, string>();
  // Brace lists are bounded: `[^}]*` from every unclosed `{` would rescan
  // to the end of the file, which is quadratic over a crafted file.
  for (const m of code.matchAll(/import\s+(\w+)\s*(?:,\s*\{[^}]{0,1000}\})?\s+from\s+["']([^"']+)["']/g)) out.set(m[1]!, m[2]!);
  for (const m of code.matchAll(/import\s+(?:\w+\s*,\s*)?\{([^}]{0,1000})\}\s*from\s+["']([^"']+)["']/g)) {
    for (const part of m[1]!.split(",")) { const name = part.trim().split(/\s+as\s+/).at(-1)!.trim(); if (name) out.set(name, m[2]!); }
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g)) out.set(m[1]!, m[2]!);
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\{([^}]{0,1000})\}\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g)) {
    for (const part of m[1]!.split(",")) { const name = part.trim().split(":").at(-1)!.trim(); if (name) out.set(name, m[2]!); }
  }
  return out;
}

/** A relative import as a repository path without extension, or null for
 *  a package import. Paths that would leave the repository are dropped. */
function resolveSpecifier(fromRel: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  return joined.startsWith("../") || joined === ".." ? null : joined;
}

const withoutExt = (rel: string) => rel.replace(/\.[^./]+$/, "");

/** Give the routes of a mounted router their full path. A router file's
 *  own paths are relative to its mount, so once a mount for it is known
 *  those bare paths are dropped; a router mounted under another mounted
 *  router gets both prefixes. Each method and full path appears once. */
function mountRoutes(routes: SourceFact[], mounts: RouteMount[], rels: string[]): SourceFact[] {
  const fileOf = (target: string) => {
    const base = withoutExt(target);
    return rels.find((r) => withoutExt(r) === base) ?? rels.find((r) => withoutExt(r) === `${base}/index`) ?? null;
  };
  const resolved = mounts.map((m) => ({ ...m, file: fileOf(m.target) })).filter((m): m is RouteMount & { file: string } => m.file !== null);
  const join = (prefix: string, path: string) => `/${[prefix, path].map((x) => x.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")}`;
  const prefixes = (file: string, depth = 0): string[] => {
    const into = resolved.filter((m) => m.file === file);
    if (!into.length || depth > 5) return [""];
    return into.flatMap((m) => prefixes(m.source, depth + 1).map((p) => join(p, m.prefix)));
  };
  const out: SourceFact[] = [];
  const seen = new Set<string>();
  const push = (fact: SourceFact) => { if (!seen.has(fact.value)) { seen.add(fact.value); out.push(fact); } };
  for (const route of routes) {
    const into = resolved.filter((m) => m.file === route.source);
    if (!into.length) { push(route); continue; }
    const [method, path = "/"] = route.value.split(/\s+/, 2);
    for (const m of into) for (const p of prefixes(m.source)) push({ value: `${method} ${join(join(p, m.prefix), path)}`, source: `${m.source} mounts ${route.source}`, inferred: route.inferred });
  }
  return out;
}

export async function scanDetails(root: string, files: string[]): Promise<Details> {
  const rels = files.map((f) => relative(root, f).split(sep).join("/"));
  const pkgPath = files.find((f) => relative(root, f) === "package.json");
  let pkg: Record<string, unknown> = {};
  if (pkgPath) try { pkg = await json(pkgPath); } catch { /* invalid manifest */ }
  const readme = files.find((f) => /^readme\.md$/i.test(relative(root, f)));
  const readmeText = readme ? await text(readme) : "";
  const pyPath = files.find((f) => relative(root, f) === "pyproject.toml");
  const py = pyPath ? pythonProject(await text(pyPath)) : null;
  const pySource = py?.table ? `pyproject.toml:${py.table}` : "";
  const npmName = typeof pkg.name === "string" ? pkg.name : "";
  const concise = (value: string) => inline(value).split(/(?<=[.!?])\s/, 1)[0]!.slice(0, 160).trim();
  const npmDescription = typeof pkg.description === "string" ? concise(pkg.description) : "";
  const [manifestName, nameSource] = npmName ? [npmName, "package.json:name"] : py?.name ? [py.name, `${pySource}.name`] : ["", ""];
  const [manifestDescription, descriptionSource] = npmDescription ? [npmDescription, "package.json:description"] : py?.description ? [py.description, `${pySource}.description`] : ["", ""];
  const entrypoints: SourceFact[] = [];
  for (const [name, target] of Object.entries(py?.scripts ?? {})) add(entrypoints, `${name} -> ${target}`, `${pySource}.scripts`);
  const project = {
    name: { value: manifestName || basename(root), source: manifestName ? nameSource : "repository directory (inferred)", inferred: !manifestName },
    description: manifestDescription ? { value: manifestDescription, source: descriptionSource } : undefined,
    purpose: paragraph(readmeText) ? { value: concise(paragraph(readmeText)), source: relative(root, readme!) } : undefined,
  };

  const structure: SourceFact[] = [];
  for (const dir of [...new Set(rels.filter((r) => r.includes("/")).map((r) => r.split("/")[0]!))].sort().slice(0, 20)) {
    add(structure, `${dir}/ - ${role(dir)}`, `${dir}/ name and contents`, true);
  }
  const routes: SourceFact[] = [], jobs: SourceFact[] = [], services: SourceFact[] = [];
  const env: SourceFact[] = [], testing: SourceFact[] = [], ci: SourceFact[] = [], infra: SourceFact[] = [], security: SourceFact[] = [];
  const todos: Record<string, number> = {};
  const models: Model[] = [];
  const schemas: SourceFact[] = [], featureFlags: SourceFact[] = [];
  const migrationFiles = new Map<string, string[]>();
  const packages: PackageSummary[] = [];
  const routeMounts: RouteMount[] = [];
  const deps = { ...(pkg.dependencies as Record<string, string> ?? {}), ...(pkg.devDependencies as Record<string, string> ?? {}) };
  for (const [lock, manager] of [["bun.lock", "Bun"], ["bun.lockb", "Bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "Yarn"], ["package-lock.json", "npm"], ["uv.lock", "uv"], ["poetry.lock", "Poetry"]] as const) {
    if (rels.includes(lock)) add(infra, `Package manager: ${manager}`, lock);
  }
  const npmPackage = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
  for (const name of Object.keys(deps).filter((name) => npmPackage.test(name))) {
    if (/^(express|fastify|next|fastapi|flask|spring|@nestjs\/core)$/.test(name)) add(services, name, "package.json dependencies");
    if (/(redis|amqplib|bull|kafka|sqs|stripe|aws-sdk|@aws-sdk|sendgrid|twilio|firebase|supabase)/i.test(name)) add(services, name, "package.json dependencies");
    if (/(jest|vitest|mocha|ava|playwright|cypress|pytest)/i.test(name)) add(testing, name, "package.json dependencies");
    if (/(passport|jsonwebtoken|jose|bcrypt|argon|oauth|auth)/i.test(name)) add(security, `Authentication dependency: ${name}`, "package.json dependencies");
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!; const rel = rels[i]!;
    if (/^\.github\/workflows\/.*\.ya?ml$/.test(rel) || /(^|\/)(\.gitlab-ci\.yml|\.circleci\/config\.yml)$/.test(rel)) add(ci, rel, rel);
    if (/(^|\/)(Dockerfile|compose\.ya?ml|docker-compose\.ya?ml|terraform|pulumi|serverless\.ya?ml|k8s|helm)(\/|$)/i.test(rel)) add(infra, rel, rel);
    if (/(?:^|\/)app\/.+\/(?:route|page)\.[jt]sx?$/.test(rel)) add(routes, `Next.js route /${rel.replace(/^.*?app\//, "").replace(/\/(?:route|page)\.[jt]sx?$/, "").replace(/\([^/]+\)\//g, "")}`, rel, true);
    if (/^(\.env\.example|\.env\.sample|env\.example)$/.test(rel)) {
      for (const m of (await text(file)).matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) add(env, m[1]!, rel);
      continue;
    }
    if (/^(?:openapi|swagger).*\.ya?ml$/i.test(basename(rel)) || /\.(?:graphql|gql)$/i.test(rel)) add(schemas, rel, rel);
    if (/(^|\/)(?:prisma\/migrations|alembic\/versions|migrations)\/.+\.(?:sql|py|js|ts)$/i.test(rel)) {
      const tool = /prisma/i.test(rel) ? "Prisma" : /alembic/i.test(rel) ? "Alembic" : /knex/i.test(rel) || "knex" in deps ? "Knex" : "migrations";
      const found = migrationFiles.get(tool) ?? [];
      found.push(rel);
      migrationFiles.set(tool, found);
    }
    if (basename(rel) === "package.json" && rel !== "package.json") {
      try { const p = await json(file); packages.push({ path: dirname(rel), name: String(p.name ?? dirname(rel)), scripts: Object.keys((p.scripts ?? {}) as object), dependencies: Object.keys((p.dependencies ?? {}) as object).slice(0, 12) }); } catch { /* invalid workspace manifest */ }
    }
    if (/(?:docker-)?compose\.ya?ml$/i.test(rel)) for (const m of (await text(file)).matchAll(/^\s{2}([A-Za-z0-9_.-]+):\s*$/gm)) add(services, `Compose service: ${m[1]}`, rel);
    if (!/\.(?:[cm]?[jt]sx?|py|java|rb|sql|prisma)$/i.test(rel)) continue;
    const code = await text(file); if (code.length > 600_000) continue;
    const springPrefix = /@RequestMapping\s*\(\s*(?:value\s*=\s*)?["']([^"'\n]+)["']/.exec(code)?.[1] ?? "";
    const imports = moduleBindings(code);
    const local = (spec: string) => resolveSpecifier(rel, spec);
    for (const m of code.matchAll(/\b\w+\.use\(\s*["'`]([^"'`\n]+)["'`]\s*,([^;\n]*)/g)) {
      // Middleware may sit between the prefix and the router, so every
      // argument that names a local module counts.
      const args = m[2]!;
      const specs = [...args.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((x) => x[1]!);
      for (const id of args.replace(/\brequire\([^)]*\)/g, "").matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) { const spec = imports.get(id[1]!); if (spec) specs.push(spec); }
      for (const spec of specs) { const target = local(spec); if (target) routeMounts.push({ prefix: m[1]!, source: rel, target }); }
    }
    for (const m of code.matchAll(/(?:app|server)\.register\(\s*(\w+)\s*,\s*\{[\s\S]{0,300}?prefix\s*:\s*["']([^"']+)["']/g)) {
      const spec = imports.get(m[1]!); const target = spec && local(spec); if (target) routeMounts.push({ prefix: m[2]!, source: rel, target });
    }
    for (const m of code.matchAll(/include_router\(\s*([\w.]+)[\s\S]{0,200}?prefix\s*=\s*["']([^"']+)["']/g)) {
      const module = m[1]!.split(".")[0]!;
      const from = new RegExp(`from\\s+([\\w.]+)\\s+import\\s+[^\\n]*\\b${module}\\b`).exec(code)?.[1];
      if (from) routeMounts.push({ prefix: m[2]!, source: rel, target: `${from.replace(/\./g, "/")}/${module}.py` });
    }
    const area = dirname(rel) === "." ? "(root)" : dirname(rel).split("/").slice(0, 2).join("/");
    const count = (code.match(/\b(?:TODO|FIXME)\b/g) ?? []).length; if (count) todos[area] = (todos[area] ?? 0) + count;
    const validRoute = (value: string) => /^\/[A-Za-z0-9._~!$&'()*+,;=:@%{}?\/[\]-]*$/.test(value);
    for (const m of code.matchAll(/\b(?:app|router|server)\.(get|post|put|patch|delete|options|head)\(\s*["'`]([^\s"'`]+)["'`]/g)) if (validRoute(m[2]!)) add(routes, `${m[1]!.toUpperCase()} ${m[2]}`, rel);
    const routers = new Set([...code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:Router\(|[\w.]+\.Router\()/g)].map((m) => m[1]!));
    for (const m of code.matchAll(/\b(\w+)\.(get|post|put|patch|delete|options|head)\(\s*["'`]([^\s"'`]+)["'`]/g)) {
      if (routers.has(m[1]!) && validRoute(m[3]!)) add(routes, `${m[2]!.toUpperCase()} ${m[3]}`, rel);
    }
    for (const m of code.matchAll(/@(?:app|router)\.(get|post|put|patch|delete)\(\s*["']([^"'\n]+)["']/g)) add(routes, `${m[1]!.toUpperCase()} ${m[2]}`, rel);
    for (const m of code.matchAll(/@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*["']([^"'\n]*)["']/g)) {
      const path = springPrefix ? `${springPrefix}/${(m[2] || "").replace(/^\//, "")}`.replace(/\/$/, "") : `/${(m[2] || "").replace(/^\//, "")}`;
      add(routes, `${m[1]!.toUpperCase().replace("MAPPING", "")} ${path}`, rel);
    }
    if (/\b(queue|worker|cron|schedule|job)\b/i.test(code)) add(jobs, rel, `${rel} keyword match`, true);
    if (/(?:\bBullMQ\b|\bnew Queue\b|\bCelery\(|\bshared_task\b|\bsidekiq\b|\bcron\.|\bschedule\.)/i.test(code)) add(jobs, rel, rel);
    if (/\b(?:feature[_-]?flags?|LaunchDarkly|Unleash|isEnabled|variation)\b/i.test(code)) add(featureFlags, rel, `${rel} feature flag signature`, true);
    if (/\b(crypto|subprocess|child_process|execFile|spawn|SELECT\s|INSERT\s|UPDATE\s|DELETE\s+FROM)\b/i.test(code)) add(security, `Review ${rel}: touches crypto, subprocess, or raw SQL`, `${rel} keyword match`);
    if (/test|spec|__tests__/.test(rel)) add(testing, rel, rel);
    if (extname(rel) === ".prisma") {
      // The body is found with indexOf rather than a lazy `[\s\S]*?\}`, which
      // rescans to the end of the file from every unclosed `model X {`.
      let next = 0;
      for (const head of code.matchAll(/model\s+(\w+)\s*\{/g)) {
        if (head.index < next) continue;
        const start = head.index + head[0].length;
        const end = code.indexOf("}", start);
        if (end === -1) break;
        next = end + 1;
        const fields: string[] = [], relations: string[] = [];
        for (const line of code.slice(start, end).split("\n")) {
          const m = /^\s*(\w+)\s+([A-Za-z]\w*)(\[\]|\?)?/.exec(line); if (!m) continue;
          const keys = [line.includes("@id") ? "PK" : "", line.includes("@unique") ? "unique" : "", line.includes("@relation") ? "FK/relation" : ""].filter(Boolean).join(", ");
          fields.push(`${m[1]} ${m[2]}${m[3] ?? ""}${keys ? ` (${keys})` : ""}`); if (/^\s*\w+\s+\w+(?:\[\]|\?)?\s+@relation/.test(line)) relations.push(`${m[1]} -> ${m[2]}`);
        }
        models.push({ name: head[1]!, fields: fields.slice(0, 12), relations });
      }
    }
    if (extname(rel) === ".sql") for (const m of code.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_]\w*)/gi)) {
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields: [], relations: [] });
    }
    // Bounded windows: an unbounded `[^)]*` on both sides of the base name
    // backtracks quadratically over a file of unclosed `class X(` lines.
    if (extname(rel) === ".py") for (const m of code.matchAll(/class\s+(\w+)\s*\(([^)]{0,500})\)\s*:/g)) {
      if (!/\b(?:Base|models\.Model)/.test(m[2]!)) continue;
      const fields = [...code.slice(m.index, m.index + 3000).matchAll(/^\s+(\w+)\s*=\s*Column\(\s*([\w.]+)([^\n]*)/gm)].map((x) => `${x[1]} ${x[2]}${/primary_key\s*=\s*True/.test(x[3]!) ? " (PK)" : ""}${/unique\s*=\s*True/.test(x[3]!) ? " (unique)" : ""}${/ForeignKey\(/.test(x[3]!) ? " (FK)" : ""}`).slice(0, 12);
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields, relations: [] });
    }
    if (/\.(?:ts|js)$/i.test(rel)) for (const m of code.matchAll(/(?:@Entity\([^)]{0,500}\)\s*export\s+class|sequelize\.define\(|pgTable\()\s*["']?(\w+)/g)) {
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields: [], relations: [] });
    }
  }
  const migrations = [...migrationFiles].map(([tool, xs]) => ({ tool, count: xs.length, latest: xs.sort().at(-1)!, source: xs[0]! }));
  return { project, entrypoints, structure, routes: mountRoutes(routes, routeMounts, rels).filter((r) => plainRoute(r.value)).slice(0, 40), models: models.slice(0, 20), jobs: jobs.slice(0, 20), services, env, testing, ci, infra, security: security.slice(0, 30), todos, migrations, schemas, featureFlags, packages, routeMounts };
}

export function erDiagram(models: Model[]): string {
  if (!models.length) return "erDiagram\n  %% No data models detected.\n";
  const lines = ["erDiagram"];
  for (const model of models.slice(0, 12)) {
    lines.push(`  ${model.name} {`);
    for (const field of model.fields.slice(0, 8)) { const [name = "field", type = "String"] = field.split(/\s+/); lines.push(`    ${type.replace(/[^A-Za-z0-9_]/g, "")} ${name}`); }
    lines.push("  }");
  }
  for (const model of models) for (const rel of model.relations) { const [, target] = rel.split(" -> "); if (target && models.some((m) => m.name === target)) lines.push(`  ${model.name} }o--|| ${target} : relates`); }
  return `${lines.join("\n")}\n`;
}

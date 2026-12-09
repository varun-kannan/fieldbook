import { basename, dirname, extname, relative, sep } from "node:path";

export type SourceFact = { value: string; source: string; inferred?: boolean };
export type Model = { name: string; fields: string[]; relations: string[] };
export type RouteMount = { prefix: string; source: string; target: string };
export type Migration = { tool: string; count: number; latest: string; source: string };
export type PackageSummary = { path: string; name: string; scripts: string[]; dependencies: string[] };
export type Details = {
  project: { name: SourceFact; description?: SourceFact; purpose?: SourceFact };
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

const text = async (path: string) => {
  try { return await Bun.file(path).text(); } catch { return ""; }
};

function paragraph(markdown: string): string {
  return markdown.split(/\r?\n\s*\r?\n/).map((p) => p.replace(/^#+\s+.*$/gm, "").replace(/\s+/g, " ").trim())
    .find((p) => p && !p.startsWith("[") && !p.startsWith("<!--") && !p.startsWith("```")) ?? "";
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

export async function scanDetails(root: string, files: string[]): Promise<Details> {
  const rels = files.map((f) => relative(root, f).split(sep).join("/"));
  const pkgPath = files.find((f) => relative(root, f) === "package.json");
  let pkg: Record<string, unknown> = {};
  if (pkgPath) try { pkg = await Bun.file(pkgPath).json() as Record<string, unknown>; } catch { /* invalid manifest */ }
  const readme = files.find((f) => /^readme\.md$/i.test(relative(root, f)));
  const readmeText = readme ? await text(readme) : "";
  const manifestName = typeof pkg.name === "string" ? pkg.name : "";
  const manifestDescription = typeof pkg.description === "string" ? pkg.description : "";
  const project = {
    name: { value: manifestName || basename(root), source: manifestName ? "package.json:name" : "repository directory (inferred)", inferred: !manifestName },
    description: manifestDescription ? { value: manifestDescription, source: "package.json:description" } : undefined,
    purpose: paragraph(readmeText) ? { value: paragraph(readmeText), source: relative(root, readme!) } : undefined,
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
  for (const name of Object.keys(deps)) {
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
      try { const p = await Bun.file(file).json() as Record<string, unknown>; packages.push({ path: dirname(rel), name: String(p.name ?? dirname(rel)), scripts: Object.keys((p.scripts ?? {}) as object), dependencies: Object.keys((p.dependencies ?? {}) as object).slice(0, 12) }); } catch { /* invalid workspace manifest */ }
    }
    if (/(?:docker-)?compose\.ya?ml$/i.test(rel)) for (const m of (await text(file)).matchAll(/^\s{2}([A-Za-z0-9_.-]+):\s*$/gm)) add(services, `Compose service: ${m[1]}`, rel);
    if (!/\.(?:[cm]?[jt]sx?|py|java|rb|sql|prisma)$/i.test(rel)) continue;
    const code = await text(file); if (code.length > 600_000) continue;
    const springPrefix = /@RequestMapping\s*\(\s*(?:value\s*=\s*)?["']([^"']+)["']/.exec(code)?.[1] ?? "";
    const imports = new Map<string, string>();
    for (const m of code.matchAll(/import\s+(\w+)\s+from\s+["']([^"']+)["']/g)) imports.set(m[1]!, m[2]!);
    for (const m of code.matchAll(/(?:app|server)\.use\(\s*["']([^"']+)["']\s*,\s*(\w+)/g)) {
      const target = imports.get(m[2]!); if (target) routeMounts.push({ prefix: m[1]!, source: rel, target });
    }
    for (const m of code.matchAll(/(?:app|server)\.register\(\s*(\w+)\s*,\s*\{[\s\S]{0,300}?prefix\s*:\s*["']([^"']+)["']/g)) {
      const target = imports.get(m[1]!); if (target) routeMounts.push({ prefix: m[2]!, source: rel, target });
    }
    for (const m of code.matchAll(/include_router\(\s*([\w.]+)[\s\S]{0,200}?prefix\s*=\s*["']([^"']+)["']/g)) {
      const module = m[1]!.split(".")[0]!;
      const from = new RegExp(`from\\s+([\\w.]+)\\s+import\\s+[^\\n]*\\b${module}\\b`).exec(code)?.[1];
      if (from) routeMounts.push({ prefix: m[2]!, source: rel, target: `${from.replace(/\./g, "/")}/${module}.py` });
    }
    const area = dirname(rel) === "." ? "(root)" : dirname(rel).split("/").slice(0, 2).join("/");
    const count = (code.match(/\b(?:TODO|FIXME)\b/g) ?? []).length; if (count) todos[area] = (todos[area] ?? 0) + count;
    for (const m of code.matchAll(/\b(?:app|router|server)\.(get|post|put|patch|delete|options|head)\(\s*["'`]([^"'`]+)["'`]/g)) add(routes, `${m[1]!.toUpperCase()} ${m[2]}`, rel);
    for (const declared of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:Router\(|[\w.]+\.Router\()/g)) {
      const escaped = declared[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const route = new RegExp(`\\b${escaped}\\.(get|post|put|patch|delete|options|head)\\(\\s*[\"'\x60]([^\"'\x60]+)[\"'\x60]`, "g");
      for (const m of code.matchAll(route)) add(routes, `${m[1]!.toUpperCase()} ${m[2]}`, rel);
    }
    for (const m of code.matchAll(/@(?:app|router)\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)) add(routes, `${m[1]!.toUpperCase()} ${m[2]}`, rel);
    for (const m of code.matchAll(/@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*["']([^"']*)["']/g)) {
      const path = springPrefix ? `${springPrefix}/${(m[2] || "").replace(/^\//, "")}`.replace(/\/$/, "") : (m[2] || "/");
      add(routes, `${m[1]!.toUpperCase().replace("MAPPING", "")} ${path}`, rel);
    }
    if (/\b(queue|worker|cron|schedule|job)\b/i.test(code)) add(jobs, rel, `${rel} keyword match`, true);
    if (/(?:\bBullMQ\b|\bnew Queue\b|\bCelery\(|\bshared_task\b|\bsidekiq\b|\bcron\.|\bschedule\.)/i.test(code)) add(jobs, rel, rel);
    if (/\b(?:feature[_-]?flags?|LaunchDarkly|Unleash|isEnabled|variation)\b/i.test(code)) add(featureFlags, rel, `${rel} feature flag signature`, true);
    if (/\b(crypto|subprocess|child_process|execFile|spawn|SELECT\s|INSERT\s|UPDATE\s|DELETE\s+FROM)\b/i.test(code)) add(security, `Review ${rel}: touches crypto, subprocess, or raw SQL`, `${rel} keyword match`);
    if (/test|spec|__tests__/.test(rel)) add(testing, rel, rel);
    if (extname(rel) === ".prisma") {
      for (const block of code.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\}/g)) {
        const fields: string[] = [], relations: string[] = [];
        for (const line of block[2]!.split("\n")) {
          const m = /^\s*(\w+)\s+([A-Za-z]\w*)(\[\]|\?)?/.exec(line); if (!m) continue;
          const keys = [line.includes("@id") ? "PK" : "", line.includes("@unique") ? "unique" : "", line.includes("@relation") ? "FK/relation" : ""].filter(Boolean).join(", ");
          fields.push(`${m[1]} ${m[2]}${m[3] ?? ""}${keys ? ` (${keys})` : ""}`); if (/^\s*\w+\s+\w+(?:\[\]|\?)?\s+@relation/.test(line)) relations.push(`${m[1]} -> ${m[2]}`);
        }
        models.push({ name: block[1]!, fields: fields.slice(0, 12), relations });
      }
    }
    if (extname(rel) === ".sql") for (const m of code.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_]\w*)/gi)) {
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields: [], relations: [] });
    }
    if (extname(rel) === ".py") for (const m of code.matchAll(/class\s+(\w+)\s*\((?:[^)]*\b(?:Base|models\.Model)[^)]*)\)\s*:/g)) {
      const fields = [...code.slice(m.index, m.index + 3000).matchAll(/^\s+(\w+)\s*=\s*Column\(\s*([\w.]+)([^\n]*)/gm)].map((x) => `${x[1]} ${x[2]}${/primary_key\s*=\s*True/.test(x[3]!) ? " (PK)" : ""}${/unique\s*=\s*True/.test(x[3]!) ? " (unique)" : ""}${/ForeignKey\(/.test(x[3]!) ? " (FK)" : ""}`).slice(0, 12);
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields, relations: [] });
    }
    if (/\.(?:ts|js)$/i.test(rel)) for (const m of code.matchAll(/(?:@Entity\([^)]*\)\s*export\s+class|sequelize\.define\(|pgTable\()\s*["']?(\w+)/g)) {
      if (!models.some((x) => x.name === m[1])) models.push({ name: m[1]!, fields: [], relations: [] });
    }
  }
  const migrations = [...migrationFiles].map(([tool, xs]) => ({ tool, count: xs.length, latest: xs.sort().at(-1)!, source: xs[0]! }));
  for (const mount of routeMounts) {
    const target = mount.target.replace(/^\.\//, "").replace(/\.[^.]+$/, "");
    for (const route of [...routes]) if (route.source.replace(/\.[^.]+$/, "").endsWith(target)) {
      const [method, path = "/"] = route.value.split(/\s+/, 2);
      add(routes, `${method} ${`${mount.prefix}/${path.replace(/^\//, "")}`.replace(/\/$/, "")}`, `${mount.source} mounts ${route.source}`);
    }
  }
  return { project, structure, routes: routes.slice(0, 40), models: models.slice(0, 20), jobs: jobs.slice(0, 20), services, env, testing, ci, infra, security: security.slice(0, 30), todos, migrations, schemas, featureFlags, packages, routeMounts };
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

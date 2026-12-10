/** Store configuration. Written at init, hand-editable afterwards. */
import type { Layout } from "./paths.ts";
import type { RulesMode } from "./rules/inject.ts";

export type Config = {
  version: number;
  retention: { hot_days: number; prompt_every_days: number };
  redaction: { enabled: boolean; entropy_warning: boolean; paths: string[] };
  scan: { ignore: string[]; max_files: number };
  rules: { targets: string[]; requested: string[]; mode: RulesMode };
};

export const DEFAULTS: Config = {
  version: 1,
  retention: { hot_days: 30, prompt_every_days: 7 },
  redaction: { enabled: true, entropy_warning: true, paths: [] },
  scan: {
    ignore: [
      "**/node_modules/**", "**/dist/**", "**/build/**", "**/.next/**", "**/out/**",
      "**/vendor/**", "**/target/**", "**/.venv/**", "**/venv/**", "**/__pycache__/**",
      "**/coverage/**", "**/.git/**", "**/*.min.js", "**/*.bundle.js", "**/*.d.ts",
    ],
    max_files: 20000,
  },
  rules: { targets: [], requested: [], mode: "full" },
};

/** The config with the defaults filled in. A file that does not parse
 *  reads as the defaults, which is what the commit hooks want: they must
 *  keep working. Commands that write config.yml or delete logs use
 *  loadChecked() instead and stop short of that. */
export async function load(layout: Layout): Promise<Config> {
  return (await loadChecked(layout)).cfg;
}

/** The config, plus why config.yml could not be used when it could not. */
export async function loadChecked(layout: Layout): Promise<{ cfg: Config; error: string | null }> {
  const f = Bun.file(layout.config);
  if (!(await f.exists())) return { cfg: structuredClone(DEFAULTS), error: null };
  let raw: unknown;
  try {
    raw = (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML.parse(await f.text());
  } catch (error) {
    return { cfg: structuredClone(DEFAULTS), error: `${layout.storePath}/config.yml does not parse (${error instanceof Error ? error.message : String(error)}).` };
  }
  if (raw !== null && raw !== undefined && (typeof raw !== "object" || Array.isArray(raw))) {
    return { cfg: structuredClone(DEFAULTS), error: `${layout.storePath}/config.yml is not a mapping of settings.` };
  }
  const cfg = merge(structuredClone(DEFAULTS), raw);
  for (const [name, value] of Object.entries(cfg.retention)) {
    if (!Number.isInteger(value) || value < 1 || value > 36_500) {
      return { cfg: structuredClone(DEFAULTS), error: `${layout.storePath}/config.yml has invalid retention.${name}; use an integer from 1 to 36500.` };
    }
  }
  return { cfg, error: null };
}

function merge(base: Config, raw: unknown): Config {
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const sec = <K extends keyof Config>(k: K) => (r[k] ?? {}) as Record<string, unknown>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const arr = (v: unknown, d: string[]) => (Array.isArray(v) ? v.map(String) : d);
  return {
    version: num(r.version, base.version),
    retention: {
      hot_days: num(sec("retention").hot_days, base.retention.hot_days),
      prompt_every_days: num(sec("retention").prompt_every_days, base.retention.prompt_every_days),
    },
    redaction: {
      enabled: bool(sec("redaction").enabled, base.redaction.enabled),
      entropy_warning: bool(sec("redaction").entropy_warning, base.redaction.entropy_warning),
      paths: arr(sec("redaction").paths, base.redaction.paths),
    },
    scan: {
      ignore: arr(sec("scan").ignore, base.scan.ignore),
      max_files: num(sec("scan").max_files, base.scan.max_files),
    },
    rules: {
      targets: arr(sec("rules").targets, base.rules.targets),
      requested: arr(sec("rules").requested, base.rules.requested),
      mode: sec("rules").mode === "lean" ? "lean" : base.rules.mode,
    },
  };
}

export function render(cfg: Config): string {
  const glob = (xs: string[]) => (xs.length ? xs.map((x) => `\n    - "${x}"`).join("") : " []");
  return `# fieldbook configuration
# Hand-edit freely. Everything here is read at run time.
version: ${cfg.version}

retention:
  # How long a full task entry stays in logs/hot/ before it is offered up
  # for pruning. Only logs are ever pruned; the bank is permanent.
  hot_days: ${cfg.retention.hot_days}
  # Pruning nags at most this often. A hook that nags on every commit is
  # a hook people delete.
  prompt_every_days: ${cfg.retention.prompt_every_days}

redaction:
  # Runs before anything touches disk, never as cleanup afterwards.
  enabled: ${cfg.redaction.enabled}
  # High-entropy strings are reported, not rewritten. Entropy scoring
  # false-positives on every hash and URL in ordinary prose, and a
  # redactor that mangles prose is a redactor people switch off.
  entropy_warning: ${cfg.redaction.entropy_warning}
  # Extra paths whose diffs are never quoted in an entry.
  paths:${glob(cfg.redaction.paths)}

scan:
  ignore:${glob(cfg.scan.ignore)}
  max_files: ${cfg.scan.max_files}

rules:
  # Tool files that receive a stub pointing at AGENTS.md. Detected at
  # init; add more by hand and run \`fieldbook sync\`.
  targets:${glob(cfg.rules.targets)}
${cfg.rules.requested.length ? `  # Set from FIELDBOOK_TARGETS or --targets. Only these names are
  # written and nothing is detected. Delete the list to detect again.
  requested:${glob(cfg.rules.requested)}
` : ""}${cfg.rules.mode === "lean" ? `  # Set from FIELDBOOK_RULES or --rules. The rules block stays short and
  # does not import 00-overview.md. Delete the line for the full rules.
  mode: lean
` : ""}`;
}

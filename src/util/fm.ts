/** YAML frontmatter over markdown. Reads with Bun's YAML parser so
 *  hand-edited files stay readable; writes with a fixed key order so
 *  machine rewrites produce a minimal, reviewable diff. */

export type Front = Record<string, unknown>;

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function parse(text: string): { front: Front; body: string } {
  const m = FENCE.exec(text);
  if (!m) return { front: {}, body: text };
  let front: Front = {};
  try {
    const parsed = (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML.parse(m[1] ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) front = parsed as Front;
    // Aliases let a few lines stand for millions of nodes, which every
    // String() or rewrite would then expand. No real entry comes close.
    if (oversized(front)) front = { _malformed: true };
  } catch {
    // A malformed block is reported by `doctor` rather than thrown here:
    // one bad file must never take down a prune or a search.
    front = { _malformed: true };
  }
  return { front, body: text.slice(m[0].length) };
}

/** Whether a parsed value has more than `budget.left` nodes, counting an
 *  aliased node every time it appears. Stops counting at the budget. */
function oversized(value: unknown, budget = { left: 10_000 }): boolean {
  if (--budget.left < 0) return true;
  if (Array.isArray(value)) return value.some((x) => oversized(x, budget));
  if (value && typeof value === "object") return Object.values(value).some((x) => oversized(x, budget));
  return false;
}

/** A YAML scalar, quoted when it would otherwise read back as something
 *  else. Inside a flow collection a comma or bracket also ends it. */
function scalar(v: unknown, flow = false): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  const candidate = s;
  let roundTrips = false;
  try {
    const parsed = (Bun as unknown as { YAML: { parse(s: string): unknown } }).YAML.parse(`value: ${candidate}`) as { value?: unknown };
    roundTrips = parsed?.value === s;
  } catch { /* quote it */ }
  if (!roundTrips || /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) || /: |#| $|^ |\r|\n|\t/.test(s) || (flow && /[,[\]{}]/.test(s))) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
  }
  return s;
}

/** A value in flow style, nested collections included, so a key fieldbook
 *  does not know is written back with the shape it was read with. */
function flowValue(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(flowValue).join(", ")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${scalar(k, true)}: ${flowValue(x)}`).join(", ")}}`;
  return v === null || v === undefined ? "null" : scalar(v, true);
}

const ORDER = ["id", "title", "branch", "author", "date", "commits", "files", "diff_stat", "tags", "origin", "durable", "enriched", "tier", "promoted_to"];

export function serialize(front: Front): string {
  const keys = Object.keys(front).sort((a, b) => {
    const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  const lines: string[] = [];
  for (const k of keys) {
    const v = front[k];
    if (v === undefined) continue;
    lines.push(`${scalar(k)}: ${v && typeof v === "object" ? flowValue(v) : scalar(v)}`);
  }
  return lines.join("\n");
}

export function compose(front: Front, body: string): string {
  return `---\n${serialize(front)}\n---\n\n${body.replace(/^\n+/, "")}`;
}

export function str(front: Front, key: string, dflt = ""): string {
  const v = front[key];
  return typeof v === "string" ? v : v === undefined || v === null ? dflt : String(v);
}
/** A boolean as people write one: true, yes and on (any case) are true;
 *  false, no and off are false. Anything else is null. */
export function boolValue(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return ["true", "yes", "on"].includes(s) ? true : ["false", "no", "off"].includes(s) ? false : null;
}
export function bool(front: Front, key: string, dflt = false): boolean {
  return boolValue(front[key]) ?? dflt;
}
export function list(front: Front, key: string): string[] {
  const v = front[key];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === "string" && v.trim()) return v.split(/[,\s]+/).filter(Boolean);
  return [];
}

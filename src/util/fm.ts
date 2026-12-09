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
  } catch {
    // A malformed block is reported by `doctor` rather than thrown here:
    // one bad file must never take down a prune or a search.
    front = { _malformed: true };
  }
  return { front, body: text.slice(m[0].length) };
}

function scalar(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  const implicit = /^(?:[-+]?\d[\d_]*(?:\.\d[\d_]*)?(?:e[-+]?\d+)?|\.inf|\.nan|\d{4}-\d{2}-\d{2}(?:[Tt ].*)?|true|false|null|yes|no|on|off|~)$/i;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(s) || /: |#| $|^ |\r|\n/.test(s) || implicit.test(s)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  }
  return s;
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
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map(scalar).join(", ")}]`);
    } else if (v && typeof v === "object") {
      const inner = Object.entries(v as Record<string, unknown>).map(([ik, iv]) => `${ik}: ${scalar(iv)}`);
      lines.push(`${k}: {${inner.join(", ")}}`);
    } else {
      lines.push(`${k}: ${scalar(v)}`);
    }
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
export function bool(front: Front, key: string, dflt = false): boolean {
  const v = front[key];
  return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : dflt;
}
export function list(front: Front, key: string): string[] {
  const v = front[key];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === "string" && v.trim()) return v.split(/[,\s]+/).filter(Boolean);
  return [];
}

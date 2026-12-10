/** Terminal output and prompting. Kept in one place so `--json` and
 *  non-interactive (agent-driven) runs behave predictably. */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const w = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: (s: string) => w("1", s),
  dim: (s: string) => w("2", s),
  red: (s: string) => w("31", s),
  green: (s: string) => w("32", s),
  yellow: (s: string) => w("33", s),
  blue: (s: string) => w("34", s),
  cyan: (s: string) => w("36", s),
  gray: (s: string) => w("90", s),
};

export const isTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

// Only the exact sequences c.* emits survive the printer, and only when
// colour is on; anything else that looks like one came from a repository.
const OWN_SGR = /(\x1b\[(?:0|1|2|31|32|33|34|36|90)m)/;
const UNSAFE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const escapeUnits = (s: string) => Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");

/** Text on its way to a terminal. File names, frontmatter, author names
 *  and commit subjects can carry OSC (window title, clipboard), CSI
 *  (clear screen) or bidi characters, and every command prints some of
 *  them. Each such character is shown as a \uXXXX escape instead, which
 *  inside a JSON string decodes back to the same text, so `--json`
 *  output passes through unchanged in meaning. */
export function forTerminal(text: string): string {
  const parts = useColor ? text.split(OWN_SGR) : [text];
  return parts.map((part, i) => (i % 2 ? part : part.replace(UNSAFE, escapeUnits))).join("");
}

/** One table cell or key: a line break in a file name must not start a
 *  line that looks like fieldbook's own output. */
const oneLine = (text: string) => forTerminal(text.replace(/[\r\n\p{Zl}\p{Zp}]+/gu, " "));

const out = (msg: string) => console.log(forTerminal(msg));
const err = (msg: string) => console.error(forTerminal(msg));

export function say(msg = "") { out(msg); }
export function step(msg: string) { out(`${c.cyan("›")} ${msg}`); }
export function ok(msg: string) { out(`${c.green("✓")} ${msg}`); }
export function warn(msg: string) { err(`${c.yellow("!")} ${msg}`); }
export function fail(msg: string) { err(`${c.red("✗")} ${msg}`); }
/** One stderr line, for the hooks, which must never print more. */
export function note(msg: string) { err(`${c.gray("fieldbook:")} ${msg.replace(/[\r\n\p{Zl}\p{Zp}]+/gu, " ")}`); }

export function die(msg: string, code = 1): never {
  fail(msg);
  process.exit(code);
}

export function heading(msg: string) {
  out(`\n${c.bold(msg)}\n${c.gray("─".repeat(Math.min(msg.length, 60)))}`);
}

/** Two-column list with aligned keys. */
export function table(rows: [string, string][], indent = "  ") {
  const flat = rows.map(([k, v]) => [oneLine(k), oneLine(v)] as const);
  const width = flat.reduce((m, r) => Math.max(m, r[0].length), 0);
  for (const [k, v] of flat) console.log(`${indent}${c.gray(k.padEnd(width))}  ${v}`);
}

let rl: import("node:readline/promises").Interface | null = null;
async function readline() {
  if (!rl) {
    const { createInterface } = await import("node:readline/promises");
    rl = createInterface({ input: process.stdin, output: process.stdout });
  }
  return rl;
}
export function closePrompt() { rl?.close(); rl = null; }

/** Free-text question. Empty answer means skipped, and skipping is always allowed. */
export async function ask(question: string, hint?: string): Promise<string> {
  if (!isTTY()) return "";
  const r = await readline();
  if (hint) out(`\n${c.bold(question)}\n${c.gray(hint)}`);
  else out(`\n${c.bold(question)}`);
  const answer = await r.question(c.gray("  (Enter to skip) ") + "> ");
  return answer.trim();
}

/** Single-key choice. `choices` maps a key to a label. */
export async function choose<K extends string>(
  question: string,
  choices: Record<K, string>,
  fallback: K,
): Promise<K> {
  if (!isTTY()) return fallback;
  const r = await readline();
  const keys = Object.keys(choices) as K[];
  out(`\n${c.bold(question)}`);
  for (const k of keys) out(`  ${c.cyan(k)}  ${choices[k]}`);
  for (;;) {
    const a = (await r.question("> ")).trim().toLowerCase();
    if (!a) return fallback;
    const hit = keys.find((k) => k.toLowerCase() === a || k.toLowerCase()[0] === a[0]);
    if (hit) return hit;
    warn(`Pick one of: ${keys.join(", ")}`);
  }
}

export async function confirm(question: string, fallback = true): Promise<boolean> {
  if (!isTTY()) return fallback;
  const r = await readline();
  const a = (await r.question(forTerminal(`${c.bold(question)} ${c.gray(fallback ? "[Y/n]" : "[y/N]")} `))).trim().toLowerCase();
  if (!a) return fallback;
  return a === "y" || a === "yes";
}

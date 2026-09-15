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

export function say(msg = "") { console.log(msg); }
export function step(msg: string) { console.log(`${c.cyan("›")} ${msg}`); }
export function ok(msg: string) { console.log(`${c.green("✓")} ${msg}`); }
export function warn(msg: string) { console.error(`${c.yellow("!")} ${msg}`); }
export function fail(msg: string) { console.error(`${c.red("✗")} ${msg}`); }

export function die(msg: string, code = 1): never {
  fail(msg);
  process.exit(code);
}

export function heading(msg: string) {
  console.log(`\n${c.bold(msg)}\n${c.gray("─".repeat(Math.min(msg.length, 60)))}`);
}

/** Two-column list with aligned keys. */
export function table(rows: [string, string][], indent = "  ") {
  const width = rows.reduce((m, r) => Math.max(m, r[0].length), 0);
  for (const [k, v] of rows) console.log(`${indent}${c.gray(k.padEnd(width))}  ${v}`);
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
  if (hint) console.log(`\n${c.bold(question)}\n${c.gray(hint)}`);
  else console.log(`\n${c.bold(question)}`);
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
  console.log(`\n${c.bold(question)}`);
  for (const k of keys) console.log(`  ${c.cyan(k)}  ${choices[k]}`);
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
  const a = (await r.question(`${c.bold(question)} ${c.gray(fallback ? "[Y/n]" : "[y/N]")} `)).trim().toLowerCase();
  if (!a) return fallback;
  return a === "y" || a === "yes";
}

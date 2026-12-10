/** Digests and promotion.
 *
 *  The disposable ninety percent of an entry dies. The ten percent still
 *  true in six months moves into the permanent bank first. */
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { Layout } from "../paths.ts";
import type { Entry } from "./entry.ts";
import * as blocks from "../util/blocks.ts";
import { atomicWrite, withLock } from "../util/fs.ts";
import { inline } from "../util/text.ts";

/** One rollup line. Every value comes from a hand-editable entry, so each
 *  is flattened to one line: a newline in a title would start a heading or
 *  a block marker of its own. */
export function digestLine(e: Entry): string {
  const sha = e.commits[0] ? `\`${inline(e.commits[0])}\` ` : "";
  const title = inline(e.title || firstSentence(e.body) || e.id);
  const ptr = e.promoted_to ? ` → ${inline(e.promoted_to)}` : "";
  const flag = e.origin === "inferred" ? " _(inferred)_" : "";
  return `- ${sha}${title}${ptr}${flag}`;
}

function firstSentence(body: string): string {
  const m = /^##\s+What changed\s*\n+([^\n#][^\n]*)/m.exec(body);
  const line = (m?.[1] ?? "").trim();
  if (!line) return "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

export function monthOf(e: Entry): string {
  const d = e.date ? new Date(e.date) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 7) : d.toISOString().slice(0, 7);
}

/** Append digest lines to the monthly rollup, one file per month. */
export async function appendDigest(layout: Layout, month: string, lines: string[]): Promise<string> {
  await mkdir(layout.digest, { recursive: true });
  const path = join(layout.digest, `${month}.md`);
  const f = Bun.file(path);
  let existing = (await f.exists()) ? await f.text() : `# ${month}\n\nRetired task entries. One line each, still greppable.\nFull reasoning for anything promoted lives in \`bank/04-decisions.md\`.\n`;
  const m = blocks.markers(`digest:${month}`, "html");
  let current = "";
  try { current = blocks.read(existing, m) ?? ""; blocks.has(existing, m); }
  catch { existing = existing.split("\n").filter((line) => line.trim() !== m.begin && line.trim() !== m.end).join("\n"); }
  const merged = [...current.split("\n").filter((l) => l.trim()), ...lines];
  await atomicWrite(path, blocks.upsert(existing, m, merged.join("\n")));
  return path;
}

/** Lift a decision into the permanent bank.
 *
 *  This is the failure the whole tool exists to prevent: a decision made
 *  in March, logged, expired in April, and rediscovered the hard way in
 *  September by someone who saw the result and thought it was overkill. */
export async function promote(layout: Layout, e: Entry, opts: { locked?: boolean } = {}): Promise<{ adr: string; path: string }> {
  return opts.locked ? promoteLocked(layout, e) : withLock(layout.store, () => promoteLocked(layout, e));
}

async function promoteLocked(layout: Layout, e: Entry): Promise<{ adr: string; path: string }> {
  const path = join(layout.bank, "04-decisions.md");
  if (e.promoted_to) return { adr: e.promoted_to, path };
  const f = Bun.file(path);
  const existing = (await f.exists()) ? await f.text() : `# Decisions\n\n`;

  const used = [...existing.matchAll(/^###\s+ADR-(\d+)/gm)].map((m) => Number(m[1]));
  const next = (used.length ? Math.max(...used) : 0) + 1;
  const adr = `ADR-${String(next).padStart(3, "0")}`;

  const decisions = section(e.body, "Decisions");
  const why = section(e.body, "Why");
  const dead = section(e.body, "Dead ends");
  const date = (e.date || new Date().toISOString()).slice(0, 10);

  const parts = [
    `### ${adr}: ${inline(e.title || e.id)}`,
    `**Status:** active, promoted from ${inline(e.id)}${e.commits[0] ? ` (\`${inline(e.commits[0])}\`)` : ""} on ${inline(date)}`,
  ];
  if (why) parts.push(why);
  if (decisions) parts.push(decisions);
  if (dead) parts.push(`**Dead ends.** ${dead.replace(/\s+/g, " ").trim()}`);
  const record = parts.join("\n\n");

  const next_ = `${existing.replace(/\s*$/, "")}\n\n${record}\n`;
  await atomicWrite(path, next_);
  return { adr, path };
}

/** Pull one `## Heading` section out of an entry body.
 *
 *  A heading matches on any line, not only at the start of the body:
 *  matching only the start makes every section except the first read
 *  as empty. */
export function section(body: string, heading: string): string {
  const lines = body.split("\n");
  const wanted = heading.trim().toLowerCase();
  const isHeading = (line: string) => /^##[ \t]/.test(line);
  const start = lines.findIndex((line) => isHeading(line) && line.slice(2).trim().toLowerCase() === wanted);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && isHeading(line));
  const text = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
  // Template prompts are multi-line HTML comments. Filtering line by line
  // leaves the tail of one behind, which then ends up quoted in a
  // permanent decision record. indexOf keeps this linear on bodies made
  // of thousands of unclosed openers.
  let raw = "";
  for (let at = 0; ;) {
    const begin = text.indexOf("<!--", at);
    if (begin < 0) { raw += text.slice(at); break; }
    raw += text.slice(at, begin);
    const close = text.indexOf("-->", begin + 4);
    if (close < 0) break;
    at = close + 3;
  }
  return raw
    .split("\n")
    .filter((l) => !/^\s*_.*_\s*$/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** An entry whose narrative sections are all empty or still TODO. */
export function isEnriched(body: string): boolean {
  if (body.includes("<!-- TODO:enrich -->")) return false;
  return section(body, "Why").length > 0;
}

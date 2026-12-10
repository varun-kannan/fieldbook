/** The search index.
 *
 *  Generated, gitignored, rebuilt on demand. Committing it would conflict
 *  on every merge, which is exactly what one-file-per-task exists to
 *  prevent. Nothing is lost by regenerating: every field here is derived
 *  from the markdown. */
import { join, relative } from "node:path";
import { readdir } from "node:fs/promises";
import type { Layout } from "./paths.ts";
import * as entryMod from "./logs/entry.ts";
import { atomicWrite } from "./util/fs.ts";

export type Doc = {
  path: string;
  kind: "bank" | "hot" | "digest";
  id?: string;
  title: string;
  date?: string;
  durable?: boolean;
  origin?: string;
  promoted?: string;
  text: string;
};

export type Index = { builtAt: string; docs: Doc[] };

async function mdIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((n) => n.isFile() && (n.name.endsWith(".md") || n.name.endsWith(".mmd"))).map((n) => join(dir, n.name));
  } catch { return []; }
}

const TODO = "<!-- TODO:enrich -->";

/** The text with unfilled scaffold sections blanked: the heading, the
 *  TODO marker and the italic placeholder under it. Those are prompts for
 *  an agent, and they would otherwise match searches such as "failed".
 *  Lines are blanked, not removed, so excerpt line numbers still match the
 *  file. */
export function withoutPrompts(text: string): string {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== TODO) continue;
    lines[i] = "";
    if (i >= 2 && lines[i - 1]!.trim() === "" && /^#{1,6}\s/.test(lines[i - 2]!)) lines[i - 2] = "";
    if (!lines[i + 1]?.startsWith("_")) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const done = lines[j]!.trimEnd().endsWith("_");
      lines[j] = "";
      if (done) break;
    }
  }
  return lines.join("\n");
}

export async function build(layout: Layout): Promise<Index> {
  const docs: Doc[] = [];

  for (const p of await mdIn(layout.bank)) {
    const text = await Bun.file(p).text();
    docs.push({
      path: relative(layout.root, p), kind: "bank",
      title: /^#\s+(.+)$/m.exec(text)?.[1] ?? p.split("/").pop() ?? "", text: withoutPrompts(text),
    });
  }

  for (const e of await entryMod.listHot(layout)) {
    docs.push({
      path: relative(layout.root, e.path), kind: "hot", id: e.id,
      title: e.title || e.id, date: e.date, durable: e.durable, origin: e.origin,
      promoted: e.promoted_to || undefined,
      text: withoutPrompts(e.body),
    });
  }

  for (const p of await mdIn(layout.digest)) {
    const text = await Bun.file(p).text();
    docs.push({
      path: relative(layout.root, p), kind: "digest",
      title: p.split("/").pop()?.replace(/\.md$/, "") ?? "", text,
    });
  }

  return { builtAt: new Date().toISOString(), docs };
}

export async function save(layout: Layout, index: Index): Promise<void> {
  await atomicWrite(layout.index, `${JSON.stringify(index)}\n`);
}

export async function loadOrBuild(layout: Layout): Promise<Index> {
  const f = Bun.file(layout.index);
  if (await f.exists()) {
    try {
      const idx = (await f.json()) as Index;
      if (idx?.docs) return idx;
    } catch { /* fall through and rebuild */ }
  }
  const built = await build(layout);
  await save(layout, built);
  return built;
}

/* ---------------- ranking ---------------- */

export type Hit = { doc: Doc; score: number; lines: { n: number; text: string }[] };

const STOP = new Set(["the", "a", "an", "of", "to", "in", "is", "it", "and", "or", "for", "on", "we", "why"]);

export function search(index: Index, query: string, limit = 10): Hit[] {
  const terms = query.toLowerCase().split(/\s+/).map((t) => t.replace(/[^\w-]/g, "")).filter((t) => t && !STOP.has(t));
  if (!terms.length) return [];
  const now = Date.now();
  const hits: Hit[] = [];

  for (const doc of index.docs) {
    const hay = `${doc.title}\n${doc.text}`;
    const lower = hay.toLowerCase();
    let score = 0;
    let matchedAll = true;

    for (const t of terms) {
      const n = lower.split(t).length - 1;
      if (n === 0) { matchedAll = false; continue; }
      score += Math.min(n, 8) * 2;
      if (doc.title.toLowerCase().includes(t)) score += 8;
      // Heading matches mean the document is about the term.
      if (new RegExp(`^#{1,4}\\s.*${t}`, "mi").test(hay)) score += 5;
    }
    if (score === 0) continue;
    if (matchedAll) score += 6;

    // The bank is curated and permanent, so it outranks a log entry that
    // merely mentions the same word.
    if (doc.kind === "bank") score *= 1.6;
    if (doc.durable) score += 4;
    if (doc.origin === "inferred") score -= 2;
    // Once a decision is promoted, the record in the bank is the
    // canonical answer and the log entry it came from is a duplicate of
    // it. Ranking the duplicate first sends a reader to the copy that is
    // about to be deleted.
    if (doc.promoted) score -= 10;
    if (doc.date) {
      const ageDays = (now - Date.parse(doc.date)) / 864e5;
      if (Number.isFinite(ageDays)) score += Math.max(0, 6 - ageDays / 30);
    }

    hits.push({ doc, score: Math.round(score * 10) / 10, lines: excerpt(hay, terms) });
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function excerpt(text: string, terms: string[], max = 3): { n: number; text: string }[] {
  const out: { n: number; text: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i] ?? "";
    const lower = l.toLowerCase();
    if (terms.some((t) => lower.includes(t))) {
      const trimmed = l.trim();
      if (trimmed.length > 4) out.push({ n: i + 1, text: trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed });
    }
  }
  return out;
}

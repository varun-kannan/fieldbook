/** fieldbook search: query the bank and the logs.
 *
 *  Without this the logs are write-only: the injected rules tell an agent
 *  to read the bank, and nothing else would ever reach a task entry.
 *  Output is plain and quotable so an agent can act on it directly. */
import { requireLayout } from "../paths.ts";
import * as indexer from "../indexer.ts";
import { heading, say, c, warn } from "../util/term.ts";
import { inline } from "../util/text.ts";

export async function search(argv: string[]): Promise<number> {
  const asJson = argv.includes("--json");
  const limit = numFlag(argv, "--limit") ?? 8;
  const query = argv.filter((a) => !a.startsWith("-") && !/^\d+$/.test(a)).join(" ").trim();
  if (!query) { warn('Usage: fieldbook search "session cache"'); return 1; }

  const layout = await requireLayout();
  const index = await indexer.build(layout);
  const hits = indexer.search(index, query, limit);

  if (asJson) { say(JSON.stringify(hits.map((h) => ({ path: h.doc.path, kind: h.doc.kind, id: h.doc.id, title: h.doc.title, score: h.score, lines: h.lines })), null, 2)); return 0; }

  if (!hits.length) {
    say(`No match for ${c.bold(inline(query))} in ${index.docs.length} documents.`);
    return 1;
  }

  // Titles and lines come from files anyone can commit; an escape sequence
  // in one must not reach the terminal.
  heading(`${hits.length} of ${index.docs.length} documents match "${inline(query)}"`);
  for (const h of hits) {
    const kind = h.doc.kind === "bank" ? c.green("bank") : h.doc.kind === "hot" ? c.yellow("hot ") : c.gray("dgst");
    const flags = [h.doc.durable ? "durable" : "", h.doc.origin === "inferred" ? "inferred" : ""].filter(Boolean).join(" ");
    say("");
    say(`${kind} ${c.bold(inline(h.doc.title || h.doc.path))} ${c.gray(`(${inline(h.doc.path)}${flags ? `, ${flags}` : ""})`)}`);
    for (const l of h.lines) say(`     ${c.gray(String(l.n).padStart(4))}  ${inline(l.text)}`);
  }
  return 0;
}

function numFlag(argv: string[], flag: string): number | null {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  const n = Number(argv[i + 1]);
  return Number.isFinite(n) ? n : null;
}

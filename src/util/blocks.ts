/** Managed blocks.
 *
 *  Everything fieldbook writes into a file you also own lives between a
 *  BEGIN/END marker pair. Rewrites replace only what sits between the
 *  markers, so hand-written content around them is never clobbered. The
 *  same mechanism is what lets a schema change in a later version
 *  regenerate a bank section without eating your edits. */

export type Marker = { begin: string; end: string };

export function markers(name: string, comment: "html" | "hash" | "slash" = "html"): Marker {
  const wrap = (s: string) =>
    comment === "html" ? `<!-- ${s} -->` : comment === "hash" ? `# ${s}` : `// ${s}`;
  return { begin: wrap(`BEGIN fieldbook:${name}`), end: wrap(`END fieldbook:${name}`) };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function has(text: string, m: Marker): boolean {
  const begins = text.split(m.begin).length - 1;
  const ends = text.split(m.end).length - 1;
  if (begins === 0 && ends === 0) return false;
  if (begins !== 1 || ends !== 1 || text.indexOf(m.begin) > text.indexOf(m.end)) {
    throw new Error(`Malformed managed block ${m.begin}: expected exactly one BEGIN followed by exactly one END.`);
  }
  return true;
}

/** Every malformed fieldbook block in a text, one description each:
 *  missing END or BEGIN, END before BEGIN, a duplicate of either. */
export function problems(text: string): string[] {
  const seen = new Map<string, string[]>();
  for (const m of text.matchAll(/(?:<!--|#|\/\/) (BEGIN|END) fieldbook:([A-Za-z0-9:._-]+)/g)) {
    const list = seen.get(m[2]!) ?? [];
    list.push(m[1]!);
    seen.set(m[2]!, list);
  }
  const out: string[] = [];
  for (const [name, order] of seen) {
    const begins = order.filter((x) => x === "BEGIN").length;
    const ends = order.length - begins;
    const block = `fieldbook:${name}`;
    if (begins > 1) out.push(`duplicate BEGIN for ${block}`);
    if (ends > 1) out.push(`duplicate END for ${block}`);
    if (begins && !ends) out.push(`missing END for ${block}`);
    if (ends && !begins) out.push(`missing BEGIN for ${block}`);
    if (begins === 1 && ends === 1 && order[0] === "END") out.push(`END before BEGIN for ${block}`);
  }
  return out;
}

export function read(text: string, m: Marker): string | null {
  const re = new RegExp(`${esc(m.begin)}\\r?\\n([\\s\\S]*?)\\r?\\n?${esc(m.end)}`);
  const hit = re.exec(text);
  return hit ? (hit[1] ?? "") : null;
}

/** Replace the block's contents, or append a fresh block when absent.
 *  Content holding the block's own marker would end the block early and
 *  leave the rest outside it, growing the file on every rewrite. */
export function upsert(text: string, m: Marker, content: string): string {
  if (content.includes(m.begin) || content.includes(m.end)) throw new Error(`Refusing to write a block whose content contains its own marker (${m.end}).`);
  const block = `${m.begin}\n${content.trim()}\n${m.end}`;
  if (has(text, m)) {
    const re = new RegExp(`${esc(m.begin)}[\\s\\S]*?${esc(m.end)}`);
    // A function replacement: generated content can contain `$&` or `$'`.
    return text.replace(re, () => block);
  }
  const sep = text.length === 0 ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${sep}${block}\n`;
}

export function remove(text: string, m: Marker): string {
  if (!has(text, m)) return text;
  const re = new RegExp(`\\n*${esc(m.begin)}[\\s\\S]*?${esc(m.end)}\\n*`);
  return text.replace(re, "\n\n").replace(/\n{3,}/g, "\n\n");
}

/** Escaping for text that comes out of a repository (folder and file
 *  names, manifest strings, route paths, commit subjects, author names)
 *  and lands in generated Markdown, Mermaid or a terminal.
 *
 *  Such text is data. Left raw, a newline in a folder name becomes a
 *  heading in a file every agent session loads, a backtick ends the code
 *  span around it, `<!--` hides what follows, a copy of a fieldbook marker
 *  splits a managed block, and bidi or zero-width characters make the
 *  bank say something other than what it shows. */

/** One line of plain text, safe inline in Markdown, inside or outside a
 *  code span. Line and paragraph separators become spaces; control and
 *  format characters (zero-width, bidi, soft hyphen, tags) are dropped. */
export function inline(value: string): string {
  return value
    .replace(/\s*[\r\n\t\p{Zl}\p{Zp}]+\s*/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/`/g, "'")
    .replace(/<!--/g, "<!- -")
    .replace(/-->/g, "- ->")
    .trim();
}

/** Inline text for a Markdown table cell, where `|` ends the cell. */
export function cell(value: string): string {
  return inline(value).replace(/\|/g, "\\|");
}

/** Inline text for a quoted Mermaid label, which ends at `"` and renders
 *  HTML. Mermaid's entity codes stand in for the characters that matter. */
export function label(value: string): string {
  return inline(value).replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;");
}

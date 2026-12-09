/** A TOML subset, enough to read a pyproject.toml: tables, arrays of
 *  tables, dotted and quoted keys, basic and literal strings (multi-line
 *  too), arrays and inline tables. Numbers, booleans and dates are kept as
 *  their source text, since nothing here computes with them. Input comes
 *  from the repository, so any malformed document throws and the caller
 *  treats the file as absent. */
export type TomlValue = string | TomlValue[] | TomlTable;
export type TomlTable = { [key: string]: TomlValue };

const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === "object" && v !== null && !Array.isArray(v);

// defineProperty makes even "__proto__" an ordinary own key, so a key in
// the document can never reach Object.prototype.
function setOwn(t: TomlTable, k: string, v: TomlValue): void {
  Object.defineProperty(t, k, { value: v, enumerable: true, writable: true, configurable: true });
}
const getOwn = (t: TomlTable, k: string): TomlValue | undefined => (Object.hasOwn(t, k) ? t[k] : undefined);

/** The table at `path` under `t`, created as needed. */
function tableAt(t: TomlTable, path: string[]): TomlTable {
  let at = t;
  for (const k of path) {
    let next = getOwn(at, k);
    if (next === undefined) { next = {}; setOwn(at, k, next); }
    // `[[x]]` followed by `[x.y]` addresses the latest element.
    if (Array.isArray(next)) next = next.at(-1);
    if (!isTable(next)) throw new Error(`TOML key ${path.join(".")} is not a table`);
    at = next;
  }
  return at;
}

function assign(t: TomlTable, path: string[], v: TomlValue): void {
  const parent = tableAt(t, path.slice(0, -1));
  const last = path.at(-1)!;
  if (getOwn(parent, last) !== undefined) throw new Error(`TOML key ${path.join(".")} is defined twice`);
  setOwn(parent, last, v);
}

const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let table = root;
  let i = 0;
  const fail = (what: string): never => { throw new Error(`TOML: ${what} at offset ${i}`); };
  const skipSpace = () => { while (text[i] === " " || text[i] === "\t") i++; };
  const skipComment = () => { if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++; };
  const skipBlank = () => {
    for (;;) {
      skipSpace(); skipComment();
      if (text[i] === "\n" || text[i] === "\r") { i++; continue; }
      return;
    }
  };
  const endOfLine = () => {
    skipSpace(); skipComment();
    if (i < text.length && text[i] !== "\n" && text[i] !== "\r") fail("unexpected text");
  };

  const string = (): string => {
    const quote = text[i]!;
    const triple = text.startsWith(quote.repeat(3), i);
    i += triple ? 3 : 1;
    // A newline right after the opening of a multi-line string is dropped.
    if (triple && text[i] === "\r") i++;
    if (triple && text[i] === "\n") i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail("unterminated string");
      if (triple ? text.startsWith(quote.repeat(3), i) : text[i] === quote) { i += triple ? 3 : 1; return out; }
      const c = text[i]!;
      if (!triple && c === "\n") fail("newline in string");
      if (quote === '"' && c === "\\") {
        const e = text[i + 1] ?? "";
        if (e === "u" || e === "U") {
          const len = e === "u" ? 4 : 8;
          const hex = text.slice(i + 2, i + 2 + len);
          if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) fail("bad unicode escape");
          const code = parseInt(hex, 16);
          if (code > 0x10ffff) fail("bad unicode escape");
          out += String.fromCodePoint(code);
          i += 2 + len;
        } else if (triple && (e === "\n" || e === "\r" || e === " " || e === "\t")) {
          // A line-ending backslash trims the whitespace that follows.
          i++;
          while (/[ \t\r\n]/.test(text[i] ?? "")) i++;
        } else {
          if (!(e in ESCAPES)) fail("bad escape");
          out += ESCAPES[e];
          i += 2;
        }
        continue;
      }
      out += c;
      i++;
    }
  };

  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skipSpace();
      if (text[i] === '"' || text[i] === "'") parts.push(string());
      else {
        const start = i;
        while (/[A-Za-z0-9_-]/.test(text[i] ?? "")) i++;
        if (i === start) fail("expected a key");
        parts.push(text.slice(start, i));
      }
      skipSpace();
      if (text[i] !== ".") return parts;
      i++;
    }
  };

  const value = (depth: number): TomlValue => {
    if (depth > 64) fail("nesting too deep");
    skipSpace();
    const c = text[i];
    if (c === '"' || c === "'") return string();
    if (c === "[") {
      i++;
      const items: TomlValue[] = [];
      for (;;) {
        skipBlank();
        if (text[i] === "]") { i++; return items; }
        items.push(value(depth + 1));
        skipBlank();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return items; }
        fail("expected , or ]");
      }
    }
    if (c === "{") {
      i++;
      const t: TomlTable = {};
      skipSpace();
      if (text[i] === "}") { i++; return t; }
      for (;;) {
        const k = key();
        if (text[i] !== "=") fail("expected =");
        i++;
        assign(t, k, value(depth + 1));
        skipSpace();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return t; }
        fail("expected , or }");
      }
    }
    const start = i;
    while (i < text.length && !/[,\]}#\r\n]/.test(text[i]!)) i++;
    const raw = text.slice(start, i).trim();
    if (!raw) fail("expected a value");
    return raw;
  };

  for (;;) {
    skipBlank();
    if (i >= text.length) return root;
    if (text[i] === "[") {
      const many = text[i + 1] === "[";
      i += many ? 2 : 1;
      const path = key();
      if (!text.startsWith(many ? "]]" : "]", i)) fail("unterminated table header");
      i += many ? 2 : 1;
      if (many) {
        const parent = tableAt(root, path.slice(0, -1));
        const last = path.at(-1)!;
        let list = getOwn(parent, last);
        if (list === undefined) { list = []; setOwn(parent, last, list); }
        if (!Array.isArray(list)) fail("not an array of tables");
        const entry: TomlTable = {};
        (list as TomlValue[]).push(entry);
        table = entry;
      } else {
        table = tableAt(root, path);
      }
      endOfLine();
      continue;
    }
    const k = key();
    if (text[i] !== "=") fail("expected =");
    i++;
    assign(table, k, value(0));
    endOfLine();
  }
}

/** The table at a dotted path, or undefined. */
export function tableOf(doc: TomlTable, ...path: string[]): TomlTable | undefined {
  let at: TomlValue | undefined = doc;
  for (const k of path) at = isTable(at) ? getOwn(at, k) : undefined;
  return isTable(at) ? at : undefined;
}

/** The string at a dotted path, or undefined. */
export function stringOf(doc: TomlTable, ...path: string[]): string | undefined {
  const parent = tableOf(doc, ...path.slice(0, -1));
  const v = parent ? getOwn(parent, path.at(-1)!) : undefined;
  return typeof v === "string" ? v : undefined;
}

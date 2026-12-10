/** Freshness sidecar.
 *
 *  Each generated bank section records the files it was built from in
 *  `<store>/sources.json`, with a content hash per file. Keeping this out
 *  of the Markdown means the bank stays readable and a hash change never
 *  shows up as a diff in a file people review.
 *
 *  Sections fall in two kinds. Most cite specific files (manifests, route
 *  files, CI configs), so only those files matter. Sections that summarize
 *  the whole tree (module map, file counts, TODO totals, folder structure)
 *  depend on every scanned file, and record a single digest of the tree
 *  instead of thousands of paths. A cited file the scan skipped (a
 *  cfg.scan.ignore match, a capped walk) is hashed directly, so it can
 *  never hide a change behind a tree digest that does not include it.
 *
 *  File hashes are only a fast pre-check. A section they flag is stale
 *  only if rendering it again, in memory, gives a different block than
 *  the one recorded, so a README edit no longer marks every tree-wide
 *  section stale when none of them would actually change.
 *
 *  The hash of each section's generated output is recorded too. A block
 *  someone edited by hand no longer matches it, and counts as stale, so
 *  sync still replaces edits inside generated blocks as documented.
 *
 *  Git-derived figures (commit counts, churn, commit style) are not file
 *  sources. They refresh whenever their section regenerates, or on
 *  `sync --full`. */
import { join, posix } from "node:path";
import { lstat } from "node:fs/promises";
import type { Layout } from "./paths.ts";
import { git } from "./util/sh.ts";
import type { Scan } from "./scan/index.ts";
import { featureGroups, renderSections } from "./bank/write.ts";
import { EMPTY as NO_HISTORY } from "./git/mine.ts";
import { atomicWrite } from "./util/fs.ts";
import { currentBranch } from "./util/sh.ts";

/** Bumped when generated output changes shape, so every section is
 *  regenerated once after an upgrade. */
export const SCHEMA = 1;

export type SectionRecord = {
  sources: string[];
  tree?: true;
  /** Hash of the generated block (or whole file, for diagrams) as written. */
  output?: string;
  /** Digest of inputs that are not files, such as the current branch. */
  context?: string;
  /** Hash of the section rendered from the scan with git history left
   *  out, which is what decides staleness after the pre-check. */
  rendered?: string;
};
export type StaleReason = "unrecorded" | "sources" | "edited";
export type Sidecar = {
  schema: number;
  store: string;
  /** Digest of every scanned path and its content. */
  tree: string;
  /** Content hash of each file a section cites. */
  files: Record<string, string>;
  sections: Record<string, SectionRecord>;
};

const TREE_SECTIONS = [
  "00-overview.md", "01-architecture.md", "07-project-brief.md", "08-system-patterns.md",
  "09-active-context.md", "12-progress.md", "flow.mmd", "er.mmd",
];

/** Which files each section is built from, given a scan. */
/** A path that can only name something inside the repository. */
const isRepoPath = (rel: string) => rel !== "" && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel) && posix.normalize(rel) === rel && !rel.startsWith("../") && rel !== "..";

export function sectionSources(scan: Scan): Record<string, SectionRecord> {
  const known = new Set(scan.sourceFiles);
  const cite = (sources: string[]): SectionRecord => {
    const files = new Set<string>();
    let tree = false;
    for (const source of sources) {
      for (const part of source.split(" mounts ")) {
        // Sources read like "src/app.ts", "package.json dependencies" or
        // "package.json:description"; the file is the leading path.
        const lead = part.split(/[ :]/)[0]!;
        const hit = [part, part.split(" ")[0]!, part.split(":")[0]!].find((x) => known.has(x)) ?? (isRepoPath(lead) ? lead : undefined);
        if (hit) files.add(hit); else tree = true;
      }
    }
    const record: SectionRecord = { sources: [...files].sort() };
    if (tree) record.tree = true;
    return record;
  };
  const src = (xs: { source: string }[]) => xs.map((x) => x.source);
  const d = scan.details;

  const out: Record<string, SectionRecord> = {
    "02-stack.md": cite([...scan.stacks.map((s) => s.manifest), ...src(d.testing), ...src(d.ci), ...src(d.infra)]),
    "03-conventions.md": cite(scan.conventions.map((c) => c.file)),
    "04-decisions.md": { sources: [] },
    "10-security.md": cite([...src(d.env), ...src(d.security), ...src(d.ci), ...src(d.infra)]),
    "11-product-context.md": cite([...(d.project.purpose ? [d.project.purpose.source] : []), ...src(d.routes.slice(0, 12))]),
    "13-errors.md": { sources: [] },
  };
  for (const name of TREE_SECTIONS) out[name] = { sources: [], tree: true };
  if (d.routes.length) out["request-flow.mmd"] = cite([...src(d.routes.slice(0, 24)), ...src(d.routeMounts)]);
  if (d.packages.length >= 2) out["packages.mmd"] = cite(d.packages.slice(0, 20).map((p) => (p.path === "." ? "package.json" : `${p.path}/package.json`)));
  for (const { file, routes } of featureGroups(scan)) out[file] = cite(src(routes));
  return out;
}

const hashOf = (bytes: ArrayBuffer | string) => Bun.hash(bytes).toString(16);

/** A scanned file's hash. A file over 4 MB (a dataset, model weights) is
 *  identified by size and mtime instead of being read whole. */
export async function hashFile(root: string, rel: string): Promise<string> {
  try {
    const file = Bun.file(join(root, rel));
    if (file.size > 4_000_000) {
      const info = await lstat(join(root, rel));
      return hashOf(`${info.size}:${info.mtimeMs}`);
    }
    return hashOf(await file.arrayBuffer());
  } catch { return "missing"; }
}

/** A cited file outside the scan is read only if it is a regular file, so
 *  a symlink in the repository cannot point the hash at something else. */
async function hashCited(root: string, rel: string): Promise<string> {
  try { if (!(await lstat(join(root, rel))).isFile()) return "missing"; } catch { return "missing"; }
  return hashFile(root, rel);
}

/** 09-active-context.md shows the branch and the task log names, neither
 *  of which is a scanned file; a change to either must make it stale. */
async function activeContextDigest(layout: Layout): Promise<string> {
  let logs: string[] = [];
  try { logs = (await Array.fromAsync(new Bun.Glob("*.md").scan({ cwd: layout.hot }))).sort(); } catch { /* no logs yet */ }
  return hashOf([await currentBranch(), ...logs].join("\n"));
}

/** Hash every scanned file, a batch at a time so a large tree does not
 *  open thousands of files at once. */
async function hashAll(root: string, rels: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < rels.length; i += 64) {
    const batch = rels.slice(i, i + 64);
    const hashes = await Promise.all(batch.map((rel) => hashFile(root, rel)));
    batch.forEach((rel, j) => out.set(rel, hashes[j]!));
  }
  return out;
}

export async function build(layout: Layout, scan: Scan): Promise<Sidecar> {
  const rels = scan.sourceFiles.toSorted();
  const hashes = await hashAll(layout.root, rels);
  const tree = hashOf(rels.map((rel) => `${rel}\0${hashes.get(rel)}`).join("\n"));
  const sections = sectionSources(scan);
  const files: Record<string, string> = {};
  for (const record of Object.values(sections)) {
    for (const rel of record.sources) files[rel] = hashes.get(rel) ?? (await hashCited(layout.root, rel));
  }
  const active = sections["09-active-context.md"];
  if (active) active.context = await activeContextDigest(layout);
  // Git-derived figures are documented as refreshing only when a section
  // regenerates, so they are left out here; otherwise every commit would
  // change the commit counts and mark sections stale.
  const rendered = await renderSections(layout, scan, NO_HISTORY);
  for (const [name, record] of Object.entries(sections)) {
    const r = rendered[name];
    if (r) record.rendered = hashOf(r.content);
  }
  return { schema: SCHEMA, store: layout.storePath, tree, files: Object.fromEntries(Object.entries(files).sort()), sections };
}

const isRecord = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);

/** The recorded sidecar, or null (everything stale) for any shape other
 *  than the one build() writes. The file is in the repository, so it can
 *  hold anything. */
export async function read(layout: Layout): Promise<Sidecar | null> {
  const tracked = await git("-C", layout.root, "ls-files", "--error-unmatch", "--", layout.sources).catch(() => "");
  if (tracked) return null;
  let value: unknown;
  try { value = await Bun.file(layout.sources).json(); } catch { return null; }
  if (!isRecord(value) || !isRecord(value.sections) || !isRecord(value.files) || typeof value.tree !== "string") return null;
  if (!Object.values(value.files).every((h) => typeof h === "string")) return null;
  const valid = Object.values(value.sections).every((r) => isRecord(r) && Array.isArray(r.sources) && r.sources.every((x) => typeof x === "string"));
  return valid ? (value as Sidecar) : null;
}

/** Sections whose sources differ between what the bank was built from
 *  and the tree as it is now. With no record, everything is stale. */
export function stale(before: Sidecar | null, after: Sidecar): string[] {
  const names = Object.keys(after.sections).sort();
  if (!before || before.schema !== after.schema || before.store !== after.store) return names;
  return names.filter((name) => {
    const was = before.sections[name];
    const now = after.sections[name]!;
    if (!was) return true;
    if (Boolean(was.tree) !== Boolean(now.tree) || (now.tree && before.tree !== after.tree)) return true;
    if (was.sources.join("\n") !== now.sources.join("\n")) return true;
    if ((was.context ?? "") !== (now.context ?? "")) return true;
    return now.sources.some((rel) => before.files[rel] !== after.files[rel]);
  });
}

/** The generated part of a bank file: the managed block for Markdown,
 *  the whole file for a diagram. Null when the file or block is gone. */
async function generatedOutput(layout: Layout, section: string): Promise<string | null> {
  const f = Bun.file(join(layout.bank, section));
  if (!(await f.exists())) return null;
  const text = await f.text();
  if (!section.endsWith(".md")) return hashOf(text);
  const hit = /<!-- BEGIN fieldbook:(generated:[^ ]+) -->\r?\n([\s\S]*?)\r?\n?<!-- END fieldbook:\1 -->/.exec(text);
  return hit ? hashOf(hit[2]!) : null;
}

/** Record what each section's generated output looks like right now. */
export async function recordOutputs(layout: Layout, sidecar: Sidecar): Promise<Sidecar> {
  for (const [name, record] of Object.entries(sidecar.sections)) {
    const output = await generatedOutput(layout, name);
    if (output) record.output = output; else delete record.output;
  }
  return sidecar;
}

/** Every stale section with the reason: no record, changed sources, or a
 *  generated block that was edited or removed since it was written. */
export async function staleWithReasons(layout: Layout, before: Sidecar | null, after: Sidecar): Promise<{ section: string; reason: StaleReason }[]> {
  // A record from another schema or store describes a different bank.
  const usable = before && before.schema === after.schema && before.store === after.store ? before : null;
  // A section whose rendering is unchanged is fresh whatever the
  // pre-check said. An older record without a rendered hash keeps the
  // pre-check's answer.
  const bySources = new Set(stale(usable, after).filter((name) => {
    const was = usable?.sections[name]?.rendered;
    return !was || was !== after.sections[name]?.rendered;
  }));
  const out: { section: string; reason: StaleReason }[] = [];
  for (const section of Object.keys(after.sections).sort()) {
    const was = usable?.sections[section];
    if (!was) { out.push({ section, reason: "unrecorded" }); continue; }
    if (bySources.has(section)) { out.push({ section, reason: "sources" }); continue; }
    if (!was.output || was.output !== (await generatedOutput(layout, section))) out.push({ section, reason: "edited" });
  }
  return out;
}

export async function save(layout: Layout, sidecar: Sidecar): Promise<void> {
  await atomicWrite(layout.sources, `${JSON.stringify(sidecar, null, 2)}\n`);
}

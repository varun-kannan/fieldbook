/** fieldbook prune: retire expiring entries.
 *
 *  Pruning is not about disk space. It is the forcing function that
 *  pushes durable decisions into the permanent bank before the
 *  disposable ninety percent around them dies.
 *
 *  The unflagged majority is retired with no interaction at all. An
 *  active repository retires sixty entries a month, and asking a person
 *  to review sixty routine entries reliably produces one thing: a person
 *  who stops running prune. */
import { unlink } from "node:fs/promises";
import { relative } from "node:path";
import { requireLayout, type Layout } from "../paths.ts";
import { loadChecked } from "../config.ts";
import { inline } from "../util/text.ts";
import * as entryMod from "../logs/entry.ts";
import type { Entry } from "../logs/entry.ts";
import * as digest from "../logs/digest.ts";
import * as indexer from "../indexer.ts";
import { heading, say, ok, warn, fail, table, c, choose, confirm, isTTY, closePrompt } from "../util/term.ts";
import { withLock } from "../util/fs.ts";
import { git } from "../util/sh.ts";

type Outcome = "keep" | "promote" | "digest" | "drop";

/** The store lock is taken only for the writes. Holding it across the
 *  review would queue every commit made while a person reads, and apply()
 *  reads each entry again under the lock anyway. */
export async function prune(argv: string[]): Promise<number> {
  const layout = await requireLayout();
  return pruneSelected(argv, layout);
}

async function pruneSelected(argv: string[], layout: Layout): Promise<number> {
  const { cfg, error } = await loadChecked(layout);
  // Pruning deletes logs. With the retention settings unreadable, the
  // 30-day default could delete logs the user chose to keep for longer.
  if (error) { fail(`${error} Prune deletes logs, so it does not run on defaults; fix the file first.`); return 1; }
  const dryRun = argv.includes("--dry-run") || argv.includes("-n");
  const autoOnly = argv.includes("--auto");
  const days = flagNumber(argv, "--days") ?? cfg.retention.hot_days;
  if (!Number.isInteger(days) || days < 1 || days > 36_500) { fail("--days must be an integer from 1 to 36500."); return 1; }

  const cutoff = Date.now() - days * 864e5;
  const all = await entryMod.listHot(layout);
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of all) {
    if (ids.has(entry.id)) duplicates.add(entry.id);
    ids.add(entry.id);
  }
  if (duplicates.size) { fail(`Duplicate task ids: ${[...duplicates].join(", ")}. Prune will not change entries until each id is unique.`); return 1; }
  const includeDirty = argv.includes("--include-dirty");
  const dirty = new Set<string>();
  if (!includeDirty) for (const entry of all) {
    if (await git("-C", layout.root, "diff", "HEAD", "--name-only", "--", relative(layout.root, entry.path))) dirty.add(entry.path);
  }
  const past = all.filter((e) => {
    const t = Date.parse(e.date || "");
    return !dirty.has(e.path) && Number.isFinite(t) && Math.min(t, Date.now()) < cutoff;
  });
  // An entry whose durable flag cannot be read is left exactly as it is.
  const unclear = past.filter((e) => e.durableRaw !== undefined);
  const expiring = past.filter((e) => e.durableRaw === undefined);

  heading("fieldbook prune");
  if (unclear.length) warn(`${unclear.length} expiring ${unclear.length === 1 ? "entry has" : "entries have"} a durable value that is not true or false (${unclear.map((e) => inline(e.id)).slice(0, 3).join(", ")}). Left hot; \`fieldbook doctor\` lists them.`);
  if (dirty.size) warn(`${dirty.size} hot ${dirty.size === 1 ? "entry has" : "entries have"} uncommitted changes and will not be pruned without --include-dirty.`);
  if (!expiring.length) {
    ok(`Nothing past ${days} days. ${all.length} ${all.length === 1 ? "entry" : "entries"} in hot.`);
    return 0;
  }

  const durable = expiring.filter((e) => e.durable);
  const routine = expiring.filter((e) => !e.durable);

  table([
    ["past " + days + " days", String(expiring.length)],
    ["routine", `${routine.length} ${c.gray("digest automatically")}`],
    ["flagged durable", `${durable.length} ${c.gray(durable.length ? "need a decision" : "")}`],
  ]);

  // Over-flagging guard. Agents will over-flag, and a review of forty
  // entries is not a review.
  let reviewable = durable;
  if (durable.length > 5 && durable.length / expiring.length > 0.6 && isTTY() && !dryRun && !autoOnly) {
    say("");
    warn(`${durable.length} of ${expiring.length} came back flagged durable. That is usually over-flagging.`);
    const back = await confirm("Treat the flagged ones as routine instead?", false);
    if (back) reviewable = [];
  }

  if (dryRun) {
    say("");
    say(c.gray("Dry run. Nothing was written."));
    for (const e of expiring) say(`  ${e.durable ? c.yellow("durable") : c.gray("routine")}  ${inline(e.id)}  ${inline(e.title) || "(untitled)"}`);
    return 0;
  }

  const results = new Map<string, Outcome>();
  for (const e of routine) results.set(e.path, "digest");
  for (const e of durable) if (!reviewable.includes(e)) results.set(e.path, "digest");

  if (reviewable.length && !autoOnly) {
    if (!isTTY()) {
      warn(`${reviewable.length} durable ${reviewable.length === 1 ? "entry needs" : "entries need"} a human decision and this is not an interactive terminal.`);
      warn("They stay hot. Run `fieldbook prune` from a terminal, or `--auto` to retire only the routine ones.");
      for (const e of reviewable) results.set(e.path, "keep");
    } else {
      say("");
      say(c.gray(`${reviewable.length} flagged ${reviewable.length === 1 ? "entry" : "entries"} to review. Everything else is already handled.`));
      for (const e of reviewable) results.set(e.path, await review(e));
    }
  } else {
    for (const e of reviewable) results.set(e.path, "keep");
  }

  const applied = await withLock(layout.store, async () => {
    const done = await apply(layout, expiring, results);
    await indexer.save(layout, await indexer.build(layout));
    return done;
  });

  heading("Done");
  table([
    ["promoted", applied.promoted.length ? c.green(applied.promoted.join(", ")) : "0"],
    ["digested", String(applied.digested)],
    ["dropped", String(applied.dropped)],
    ["kept hot", String(applied.kept)],
  ]);
  if (applied.digestFiles.length) {
    say("");
    for (const f of [...new Set(applied.digestFiles)]) say(c.gray(`  ${relative(process.cwd(), f)}`));
  }
  closePrompt();
  return 0;
}

async function review(e: Entry): Promise<Outcome> {
  say("");
  // Entries are committed files; what they hold is shown, never executed
  // by the terminal.
  say(`${c.bold(inline(e.title || e.id))}  ${c.gray(inline(e.id))}`);
  say(c.gray(`  ${inline((e.date || "").slice(0, 10))}, ${inline(e.commits.join(", ")) || "no commits"}, ${e.origin}`));
  const why = digest.section(e.body, "Why");
  const decisions = digest.section(e.body, "Decisions");
  if (why) say(`  ${indent(inline(why), 90)}`);
  if (decisions) say(c.gray(`  ${indent(inline(decisions), 140)}`));

  return choose<Outcome>(
    "What happens to it?",
    {
      promote: "lift the decision into the bank, then digest the rest",
      digest: "one line in the monthly rollup, delete the entry",
      keep: "leave it hot, reset the clock",
      drop: "delete it with no digest line",
    },
    "promote",
  );
}

function indent(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export async function apply(layout: Layout, expiring: Entry[], results: Map<string, Outcome>) {
  const digested: Record<string, string[]> = {};
  const promoted: string[] = [];
  const digestFiles: string[] = [];
  let dropped = 0, kept = 0, digestedCount = 0;

  const changed = new Set<string>();
  for (const e of expiring) {
    const outcome = results.get(e.path) ?? "keep";
    const fresh = await entryMod.read(e.path);
    if (!fresh) continue;
    // Flagged durable (or given an unreadable flag) since it was
    // selected: that decision was made without the person who flagged it.
    if (outcome !== "keep" && (fresh.durable !== e.durable || fresh.durableRaw !== undefined)) { changed.add(e.path); continue; }

    if (outcome === "keep") {
      // Resetting the date is what "resets the clock" means. The entry
      // stays exactly as written, it just stops expiring today.
      fresh.date = new Date().toISOString();
      await entryMod.write(fresh);
      kept += 1;
      continue;
    }

    if (outcome === "drop") {
      await unlink(e.path).catch(() => {});
      dropped += 1;
      continue;
    }

    if (outcome === "promote") {
      const { adr, path } = await digest.promote(layout, fresh, { locked: true });
      const latest = await entryMod.read(e.path);
      if (latest) { latest.promoted_to = adr; await entryMod.write(latest); }
      promoted.push(adr);
      digestFiles.push(path);
    }

    const month = digest.monthOf(fresh);
    (digested[month] ??= []).push(digest.digestLine(fresh));
    digestedCount += 1;
  }

  for (const [month, lines] of Object.entries(digested)) {
    digestFiles.push(await digest.appendDigest(layout, month, lines));
  }

  // Delete only after every digest write succeeds. A full disk or failed
  // write must leave the source entries available for a safe retry.
  for (const e of expiring) {
    const outcome = results.get(e.path) ?? "keep";
    if ((outcome === "digest" || outcome === "promote") && !changed.has(e.path)) await unlink(e.path);
  }

  return { promoted, digested: digestedCount, dropped, kept, digestFiles };
}

function flagNumber(argv: string[], flag: string): number | null {
  const i = argv.indexOf(flag);
  if (i === -1) return null;
  const n = Number(argv[i + 1]);
  return Number.isFinite(n) ? n : Number.NaN;
}

/** fieldbook pending: what is waiting for a narrative.
 *  Output is shaped for an agent to act on directly. */
import { requireLayout } from "../paths.ts";
import * as pendingMod from "../logs/pending.ts";
import { heading, say, table, c, ok } from "../util/term.ts";
import { inline } from "../util/text.ts";

export async function pending(argv: string[]): Promise<number> {
  const layout = await requireLayout();
  const asJson = argv.includes("--json");

  // Derived on every call, so an entry someone filled in by hand simply
  // stops appearing. There is nothing to reconcile.
  const live = await pendingMod.read(layout);

  if (asJson) { say(JSON.stringify(live, null, 2)); return 0; }

  if (!live.length) { ok("Nothing pending. Every entry has its reasoning."); return 0; }

  heading(`${live.length} ${live.length === 1 ? "item needs" : "items need"} a narrative`);
  table(live.map((i) => [inline(i.id), `${inline(i.file)}  ${c.gray((inline(i.subject) || "(untitled)").slice(0, 60))}`]));
  say("");
  say(`${c.cyan("›")} Fill task ${c.bold("## Why")} / ${c.bold("## Decisions")} sections and each listed bank prompt.`);
  say(c.gray("  Leave `origin: inferred` as it is. It tells a later reader that the"));
  say(c.gray("  reasoning was reconstructed rather than witnessed, which matters."));
  return 0;
}

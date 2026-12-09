/** fieldbook promote <id>: lift one entry's decision into the bank by
 *  hand, without waiting for it to expire. */
import { requireLayout } from "../paths.ts";
import * as entryMod from "../logs/entry.ts";
import * as digest from "../logs/digest.ts";
import * as indexer from "../indexer.ts";
import { heading, table, say, warn, c, ok } from "../util/term.ts";
import { relative } from "node:path";

export async function promote(argv: string[]): Promise<number> {
  const id = argv.find((a) => !a.startsWith("-"));
  if (!id) { warn("Usage: fieldbook promote <task-id>"); return 1; }

  const layout = await requireLayout();
  const e = await entryMod.byId(layout, id);
  if (!e) { warn(`No hot entry with id ${id}. Try \`fieldbook search\` or look in ${layout.storePath}/logs/hot/.`); return 1; }

  if (e.promoted_to) { warn(`${e.id} was already promoted as ${e.promoted_to}.`); return 1; }

  const decisions = digest.section(e.body, "Decisions");
  const why = digest.section(e.body, "Why");
  if (!decisions && !why) {
    warn(`${e.id} has no Why or Decisions section to promote. Fill one in first.`);
    return 1;
  }

  const { adr, path } = await digest.promote(layout, e);
  e.promoted_to = adr;
  e.durable = true;
  await entryMod.write(e);
  await indexer.save(layout, await indexer.build(layout));

  heading("Promoted");
  table([["entry", e.id], ["record", c.green(adr)], ["file", relative(process.cwd(), path)]]);
  say("");
  say(c.gray("The entry stays hot until it expires. When it does, the decision is"));
  say(c.gray("already safe and only the disposable part of the entry is deleted."));
  ok("done");
  return 0;
}

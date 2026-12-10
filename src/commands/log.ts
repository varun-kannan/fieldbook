/** fieldbook log: write or edit a task entry by hand.
 *
 *  The agent is the primary writer and usually creates this file itself.
 *  This command exists for the times a person is doing it. */
import { join, relative } from "node:path";
import { requireLayout } from "../paths.ts";
import * as entryMod from "../logs/entry.ts";
import { currentBranch, git } from "../util/sh.ts";
import { heading, ok, say, table, c, warn } from "../util/term.ts";
import { withLock } from "../util/fs.ts";
import { inline } from "../util/text.ts";
import { load } from "../config.ts";
import { redact } from "../redact.ts";

export async function log(argv: string[]): Promise<number> {
  const layout = await requireLayout();
  const wantsClose = argv.includes("--close");
  const wantsNew = argv.includes("--new") || (argv.length === 0 && !wantsClose);
  const titleIdx = argv.indexOf("--title");
  const title = titleIdx >= 0 ? (argv[titleIdx + 1] ?? "") : "";
  const durable = argv.includes("--durable");
  const print = argv.includes("--print");

  if (wantsClose) {
    const open = await withLock(layout.store, async () => {
      const found = await entryMod.openTask(layout, await currentBranch());
      if (!found) return null;
      const fresh = await entryMod.read(found.path);
      if (!fresh) return null;
      fresh.closed = true;
      await entryMod.write(fresh);
      return fresh;
    });
    if (!open) { warn("No open task on this branch."); return 1; }
    ok(`Closed ${open.id}. Later commits on this branch start a new task.`);
    return 0;
  }

  if (!wantsNew && !print) {
    const open = await entryMod.openTask(layout, await currentBranch());
    if (!open) { warn("No open task on this branch. `fieldbook log --new` starts one."); return 1; }
    say(inline(relative(process.cwd(), open.path)));
    return 0;
  }

  const branch = await currentBranch();
  const redactOn = (await load(layout)).redaction.enabled;
  const safe = (value: string) => (redactOn ? redact(value, { entropyWarning: false }).text : value);
  const author = safe((await git("config", "user.name")) || process.env.USER || "");
  const id = entryMod.newId();
  const e: entryMod.Entry = {
    ...entryMod.blank(id),
    path: join(layout.hot, entryMod.fileNameFor(id)),
    title: safe(title), branch, author,
    durable,
    body: entryMod.TEMPLATE,
  };

  if (print) { say(entryMod.serializeEntry(e)); return 0; }

  const closed = await withLock(layout.store, async () => {
    await entryMod.write(e);
    return entryMod.closeOthers(layout, branch, e.id);
  });
  heading("New task entry");
  table([
    ["id", inline(e.id)],
    ["file", inline(relative(process.cwd(), e.path))],
    ["branch", inline(branch)],
    ["durable", durable ? c.green("true") : "false"],
    ...(closed ? ([["closed", `${closed} earlier task${closed === 1 ? "" : "s"} on this branch`]] as [string, string][]) : []),
  ]);
  say("");
  say(`${c.cyan("›")} Fill in ${c.bold("## Why")} before you commit.`);
  say(c.gray("  The next commit on this branch attaches itself to this entry automatically."));
  ok("ready");
  return 0;
}

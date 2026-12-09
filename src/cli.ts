#!/usr/bin/env bun
/** fieldbook: a repository that keeps its own memory. */
import { init } from "./commands/init.ts";
import { sync } from "./commands/sync.ts";
import { log } from "./commands/log.ts";
import { pending } from "./commands/pending.ts";
import { prune } from "./commands/prune.ts";
import { promote } from "./commands/promote.ts";
import { search } from "./commands/search.ts";
import { doctor } from "./commands/doctor.ts";
import { prepareCommitMsg, postCommit } from "./hooks/run.ts";
import { uninstall } from "./hooks/install.ts";
import { findRoot } from "./paths.ts";
import { c, say, closePrompt, warn } from "./util/term.ts";

const VERSION = "0.1.0";

const HELP = `${c.bold("fieldbook")} ${c.gray(VERSION)} - a repository that keeps its own memory

${c.bold("USAGE")}
  fieldbook <command> [options]

${c.bold("SETUP")}
  init            Interview, scan, confirm, then write the store
                    --all-tools  write a stub for every known agent tool
                    --yes        skip the interview and the gate
                    --force      redo init over an existing store
  sync            Rescan the code, refresh generated blocks, reinject rules
  doctor          Find drift and offer repairs        --fix

${c.bold("EVERY DAY")}
  log --new       Start a task entry          --title "..."  --durable  --print
  log --close     Finish the open task on this branch
  search <query>  Query the bank and the logs          --json  --limit N
  pending         List entries still missing a narrative      --json

${c.bold("RETENTION")}
  prune           Retire expiring entries     --dry-run  --auto  --days N
  promote <id>    Lift one entry's decision into the bank now

${c.bold("PLUMBING")}
  hook <name>     Run a git hook. Installed automatically; not for humans.
  uninstall       Remove fieldbook's git hooks, leaving the store intact.

${c.gray("The bank is permanent and never pruned. Only logs expire, and anything")}
${c.gray("flagged durable stays hot until someone decides whether to promote it.")}
`;

async function main(argv: string[]): Promise<number> {
  const [cmd = "", ...rest] = argv;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { say(HELP); return 0; }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { say(VERSION); return 0; }

  switch (cmd) {
    case "init": return init(rest);
    case "sync": return sync(rest);
    case "log": return log(rest);
    case "pending": return pending(rest);
    case "prune": return prune(rest);
    case "promote": return promote(rest);
    case "search": return search(rest);
    case "doctor": return doctor(rest);

    case "hook": {
      // Hooks must never fail a commit. Everything here is swallowed.
      const name = rest[0];
      try {
        if (name === "prepare-commit-msg") await prepareCommitMsg(rest.slice(1));
        else if (name === "post-commit") await postCommit();
      } catch { /* deliberate */ }
      return 0;
    }

    case "uninstall": {
      const root = await findRoot();
      if (!root) { warn("Not inside a git repository."); return 1; }
      const removed = await uninstall(root);
      say(removed.length ? `Removed fieldbook from ${removed.length} hook${removed.length === 1 ? "" : "s"}.` : "No fieldbook hooks found.");
      say(c.gray("The store in .fieldbook/ was left alone. Delete it by hand if you meant to."));
      return 0;
    }

    default:
      warn(`Unknown command: ${cmd}`);
      say(c.gray("Run `fieldbook help` for the list."));
      return 1;
  }
}

let code = 0;
try {
  code = await main(process.argv.slice(2));
} catch (err) {
  console.error(`${c.red("✗")} ${err instanceof Error ? err.message : String(err)}`);
  if (process.env.FIELDBOOK_DEBUG) console.error(err);
  code = 1;
} finally {
  closePrompt();
}
process.exit(code);

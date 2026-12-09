#!/usr/bin/env bun
/** fieldbook: a repository that keeps its own memory. */
import { init } from "./commands/init.ts";
import { sync } from "./commands/sync.ts";
import { log } from "./commands/log.ts";
import { pending } from "./commands/pending.ts";
import { prune } from "./commands/prune.ts";
import { promote } from "./commands/promote.ts";
import { search } from "./commands/search.ts";
import { doctor, JSON_SCHEMA } from "./commands/doctor.ts";
import { prepareCommitMsg, postCommit } from "./hooks/run.ts";
import { uninstall } from "./hooks/install.ts";
import { findRoot, flagValue, requestedStore, stripGlobalFlags, validateStore, STORE } from "./paths.ts";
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
  sync            Rescan the code, refresh stale generated blocks, reinject rules
                    --full       regenerate every section, stale or not
  doctor          Find drift and offer repairs        --fix  --json

${c.bold("EVERY DAY")}
  log --new       Start a task entry          --title "..."  --durable  --print
  log --close     Finish the open task on this branch
  search <query>  Query the bank and the logs          --json  --limit N
  pending         List entries still missing a narrative      --json

${c.bold("GLOBAL OPTIONS")}
  --store <path>  Store directory relative to the repository root
                  (env FIELDBOOK_STORE, default .fieldbook)
  --targets <ids> Rules files to write, comma list: agents, claude,
                  gemini, cursor, cline, copilot, windsurf, junie
                  (env FIELDBOOK_TARGETS, default: detected tools)
  --rules <mode>  full, or lean for a short rules block that does not
                  import 00-overview.md (env FIELDBOOK_RULES, default full)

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
  const [cmd = "", ...rawRest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { say(HELP); return 0; }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { say(VERSION); return 0; }

  const rest = stripGlobalFlags(rawRest);
  const store = flagValue(rawRest, "--store");
  const targets = flagValue(rawRest, "--targets");
  const rulesMode = flagValue(rawRest, "--rules");
  // A caller parsing doctor --json gets JSON for a bad store too, in the
  // same shape as an uninitialized one.
  const jsonDoctor = cmd === "doctor" && rest.includes("--json");
  const storeError = (error: unknown): number => {
    if (!jsonDoctor) throw error;
    say(JSON.stringify({ schema: JSON_SCHEMA, initialized: false, error: error instanceof Error ? error.message : String(error) }, null, 2));
    return 1;
  };
  if (store === "") return storeError(new Error("--store needs a path relative to the repository root."));
  if (targets === "") return storeError(new Error("--targets needs a comma list, for example agents,claude."));
  if (rulesMode === "") return storeError(new Error("--rules needs a mode: full or lean."));

  // Commands read the store and targets from the environment, so the
  // flags are folded in once here. The flag wins over an inherited value.
  if (targets !== undefined) process.env.FIELDBOOK_TARGETS = targets;
  if (rulesMode !== undefined) process.env.FIELDBOOK_RULES = rulesMode;
  if (store !== undefined || process.env.FIELDBOOK_STORE !== undefined) {
    const root = await findRoot();
    if (root) {
      try { process.env.FIELDBOOK_STORE = await validateStore(root, requestedStore(rawRest)); } catch (error) { return storeError(error); }
    }
  }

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
      say(c.gray(`The store in ${process.env.FIELDBOOK_STORE ?? STORE}/ was left alone. Delete it by hand if you meant to.`));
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

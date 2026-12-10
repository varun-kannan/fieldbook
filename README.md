# fieldbook

A repository that keeps its own memory. Agents read it before working and
write to it after, and it prunes itself so it never becomes the junk
drawer nobody opens.

Run it from this checkout with Bun:

```bash
bun run src/cli.ts init
```

---

## The problem, as a story

**March, day one.** Someone runs `init` on a payments service that three
people maintain. The interview asks five questions. Four get quick
answers. The fifth asks what nobody should touch, and they type that the
retry queue depends on an ordering guarantee that is nowhere in the code.
No scanner would ever have found that sentence. It is now permanent.

**March, week two.** An agent session opens on a bug where sessions drop
in staging. The bank is already loaded, because the rules file imports it
rather than asking the agent to go find it. The agent knows about the
retry queue before it writes a line. It traces the bug to three pods
behind a load balancer, adds Redis, rejects two alternatives, and writes
the entry. On commit, one hook stamps the task id into a trailer and
another attaches commit metadata and redacts secrets from the stored
narrative.

**March, week three.** Someone commits by hand at the end of a long day
and writes nothing. The hook does not block them. It records what it can
prove and leaves the *why* blank rather than inventing it. A later person
or agent can reconstruct the narrative while its `inferred` marker keeps
that distinct from witnessed reasoning.

**April.** Sixty entries cross the thirty-day line. Fifty-four routine
entries collapse into digest lines. Six carry the durable flag and stay
hot until someone reviews them.

**September.** A new person sees Redis running for one service and thinks
it is an unnecessary dependency. They open an agent session to remove it.
The agent has already read the bank, and before touching anything it
surfaces this:

```
### ADR-001: Redis for session cache
**Status:** active, promoted from t-5pgweh on 2026-03-03

We run three pods behind a load balancer. In-process sessions broke
whenever a request landed on a different pod than the login.

- Rejected node-cache: no cross-process sharing, which is the entire
  problem we were solving.
- Rejected sticky sessions: couples session correctness to
  load-balancer config we do not control.
```

The two days they were about to spend rediscovering March are never
spent. That is the entire product.

The scanner, hooks and pruning commands maintain generated content. People
and agents still own narrative, durable review and text outside generated
blocks.

---

## Two guarantees

Every design decision below follows from these.

**Git already holds the diffs.** The task log is only the narrative layer
on top. Over-pruning can lose commentary, never code. This is what makes
aggressive pruning safe.

**The bank is never pruned.** Only logs expire. Logs are a fast-moving
stream; the bank is slow, curated and permanent.

## Install

Build and install a standalone binary without writing outside the requested
destination:

```bash
bun run build
FIELDBOOK_HOME="$HOME/.fieldbook" dist/fieldbook init --yes
```

`init` installs through a sibling temporary file and atomic rename, so an
upgrade cannot truncate the binary currently running. During development,
`bun run src/cli.ts init --yes` installs a launcher for this checkout instead.
Tests and packaging can set `FIELDBOOK_HOME` to an isolated directory.

## Layout

```
your-repo/
├── AGENTS.md                  ← the real rules, in a managed block
├── CLAUDE.md                  ← stub, only if Claude Code was detected
└── .fieldbook/
    ├── config.yml             ← retention, redaction, ignore globs
    ├── index.json             ← generated, gitignored, rebuilt on demand
    ├── sources.json           ← generated, gitignored: what each section was built from
    ├── bank/                  ← PERMANENT. never pruned.
    │   ├── 00-overview.md     ← the page always read (imported with full rules)
    │   ├── 01-architecture.md ← module map, import graph, ownership
    │   ├── 02-stack.md        04-decisions.md   06-gotchas.md
    │   ├── 03-conventions.md  05-glossary.md    flow.mmd
    │   ├── 07-project-brief.md     er.mmd
    │   ├── 08-system-patterns.md
    │   ├── 09-active-context.md
    │   ├── 10-security.md
    │   ├── 11-product-context.md  12-progress.md  13-errors.md
    │   ├── features/              one file per detected route area
    │   ├── request-flow.mmd       capped route-to-module flows
    │   └── packages.mmd           monorepo package dependencies, when useful
    │   └── memory-index.md    summaries and token estimates
    └── logs/
        ├── hot/               ← full entries, last 30 days
        │   └── 2026-09-11-t-5pgweh.md
        └── digest/            ← monthly rollups, ~10× smaller
            └── 2026-09.md
```

## Commands

| Command | Does |
|---|---|
| `init` | Interview, scan, confirm, then write the store |
| `sync` | Rescan, refresh stale generated blocks, reinject rules. `--full` |
| `log --new` | Start a task entry. `--close` finishes it |
| `search <q>` | Query the bank and the logs, ranked. `--json` |
| `pending` | Task entries and bank sections still missing narrative |
| `prune` | Retire expiring entries. `--dry-run`, `--auto`, `--days N`, `--include-dirty` |
| `promote <id>` | Lift one decision into the bank now |
| `doctor` | Find drift and offer repairs. `--fix`, `--json` |

Every command also takes `--store <path>`, `--targets <list>` and
`--rules <mode>`, described below.

## Store location

The store lives at `.fieldbook/` unless told otherwise. Set
`FIELDBOOK_STORE` or pass `--store <path>` (the flag wins) to keep it
somewhere else, for example `.harness/memory`. The path is relative to
the repository root. Absolute paths, `..`, a path that runs through a
symlink or a file, anything inside `.git` (in any letter case), a path
that starts with `-`, and characters other than letters, digits, `.`,
`-`, `_` and `/` are refused before anything is written. A store that
contains a symlink anywhere inside it is refused too, so a cloned
repository cannot point the bank or the logs at a file outside it.

Every command uses the configured store, including the git hooks. `init`
writes the store path into each hook (`fieldbook hook post-commit --store
".harness/memory"`), so a commit made from a shell without the variable
still lands in the right place. `sync` refreshes the store path in hooks
that are already installed and leaves removed hooks removed.

Hooks go where git runs them (`git rev-parse --git-path hooks`), which
respects `core.hooksPath` and, in a linked worktree, is the shared hooks
directory of the main repository. The effective directory must stay inside
the work tree or git common directory, so a global hooks path is reported and
left unchanged. An existing shell hook is wrapped: its
body runs in a subshell, fieldbook runs after it, and the hook exits with
the original status. Any other existing hook (Python, Node, a binary, or
a symlink) is moved aside to `fieldbook-orig/<hook>` in the hooks
directory, untouched and under its own name (a script that dispatches on
its file name still works), and a new shell hook calls it with the same
arguments before running fieldbook. An original that an earlier release
left at `<hook>.fieldbook-orig` moves there on the next install. `fieldbook uninstall` moves it back exactly as it was, and
keeps a wrapped hook executable. An earlier release wrapped non-shell
hooks in shell syntax too, which breaks them; `doctor` reports such a
hook, and `init`, `sync` or `doctor --fix` restore the original as
`fieldbook-orig/<hook>` and call it, while `uninstall` puts the original
back in place.

When a non-default store is requested and a `.fieldbook/` store already
exists, `init` and `sync` move it and print one line saying what moved.
The move copies the store beside its destination, verifies every file's
content hash, renames the copy into place and only then deletes the
original. References to `.fieldbook/` in the generated blocks of the
bank, in the managed rules blocks of `AGENTS.md`, `CLAUDE.md` and the
other rules files, in the hooks and in `.gitignore` are rewritten. Text
outside managed blocks, in bank files and rules files alike, is left as
it was. A run killed partway leaves either the original untouched or a
marker the next run uses to finish the move; the original is deleted
only if every file in it matches the copy on disk. A marker is only
trusted to say that a move from `.fieldbook/` to the requested path was
under way: one that names any other paths, or has any other shape, is
ignored with a warning. If both a
`.fieldbook/` store and a store at the requested path exist, fieldbook
stops and asks you to keep one. It never merges them. An empty directory
at the requested path does not count as a store.

## Rules targets

By default `AGENTS.md` is always written and a stub goes to each tool
detected in the repository (`--all-tools` writes all of them). Set
`FIELDBOOK_TARGETS` or pass `--targets <list>` to name the files instead:

| Name | File |
|---|---|
| `agents` | `AGENTS.md` |
| `claude` | `CLAUDE.md` |
| `gemini` | `GEMINI.md` |
| `cursor` | `.cursor/rules/fieldbook.mdc` |
| `cline` | `.clinerules` |
| `copilot` | `.github/copilot-instructions.md` |
| `windsurf` | `.windsurfrules` |
| `junie` | `.junie/guidelines.md` |

With a list, fieldbook writes or updates only those files and never
creates the others, including during `doctor --fix`. It does not delete
files written earlier. The list is saved as `rules.requested` in
`config.yml`, so a later run without the variable keeps to it; delete that
key to return to detection. When `agents` is not in the list, each named
file carries the full rules instead of a pointer to `AGENTS.md`. An
unknown name in the saved list is ignored with a warning (and a `doctor`
finding); an unknown name in `--targets` or `FIELDBOOK_TARGETS` is an
error.

A rules file, or a folder on the way to it, that is a symlink is skipped
with a note rather than written through, and the same holds for
`.gitignore`. Fieldbook never reads or writes through a link inside the
repository: a symlinked manifest, `tsconfig.json` or workspace
`package.json` is ignored by the scanner, and so is a hard-linked file,
whose other name may be outside the repository. Dependency names are kept
only when they are valid npm, PyPI, Go module or gem names, and
`tsconfig.json` notes only repeat compiler option values TypeScript
defines. A malformed managed block (a missing END, END before BEGIN, or a
duplicate marker) leaves that file untouched; `sync` carries on with the
others and `doctor` names the file and the problem.

Every command prints repository text (file and folder names, ids,
frontmatter, author names) through one printer that shows terminal
control, format and bidi characters as `\uXXXX` escapes, so a file name
cannot set the window title, write the clipboard or clear the screen.
In `--json` output the same escapes decode back to the original text.

The rules block imports `<store>/bank/00-overview.md`, names the store
path for the bank and logs, and points agents at
`<store>/bank/memory-index.md` for selective loading. With a non-default
store, the command it suggests is `fieldbook log --new --store <path>`.

Set `FIELDBOOK_RULES=lean` or pass `--rules lean` when something else
already loads an index of the bank at session start. The block in every
rules file it writes then drops the `00-overview.md` import and shrinks
to about 100 tokens: where the memory is, the memory index for selective
loading, the command for logging work, and two rules (check
`04-decisions.md` before a change, log the work after it). In
`CLAUDE.md` next to `AGENTS.md` the block is just the `@AGENTS.md`
import. The flag wins over the variable, and the default, `full`, is the
block described above. A lean choice is saved as `rules.mode` in
`config.yml`, so later runs and `doctor --fix` keep it until
`--rules full` switches back. Switching rewrites only the managed block.

## Freshness

Each generated section records the files it was built from in
`<store>/sources.json`, with a content hash per file and the hash of the
generated block as written. Sections that summarize the whole tree
(module map, file counts, folder structure, TODO totals, diagrams of the
module graph) record one digest of every scanned file instead of a path
list. `09-active-context.md` also records the current branch and the
names of the task logs it lists. Nothing about sources is written into
the Markdown.

These hashes are a fast first check. A section they flag counts as stale
only if rendering it again from the current scan would change its
generated block, so a README edit or a new function that changes no
scanned fact leaves the bank fresh. A commit that writes a task log
does change `09-active-context.md`, which lists recent logs.

`sync` regenerates only sections whose sources changed, whose generated
block was edited by hand, or that have no record yet. `sync --full`
regenerates all of them. Git-derived figures such as commit counts and
churn are not file sources; they refresh whenever their section is
regenerated, or with `--full`. `doctor` lists stale sections, and `init`
finishes with a fresh record.

Agent instruction files are not scanned: `AGENTS.md`, `CLAUDE.md`,
`CLAUDE.local.md` and `GEMINI.md` at any depth, the root `.gitignore`,
every rules file and tool folder in the targets table (`.claude/`,
`.cursor/`, `.github/copilot-instructions.md` and the rest), the
`.harness/` folder at the repository root (the hosting engine's own
files), and the store itself. fieldbook writes some of these itself and a tool that runs
it writes others right after `init`, so counting them would leave a new
bank stale and make an edit to agent rules look like a code change. The
rest of a folder that holds a nested store is scanned as usual: a store
at `.github/fb` leaves `.github/workflows/` visible.

## doctor --json

`fieldbook doctor --json` prints one JSON object and makes no repairs.
It exits 0 when the store exists. Otherwise it exits 1 and prints one of
these instead of the full report:

- before `init`: `{"schema": 1, "initialized": false, "root": ..., "store": ...}`
- outside a git repository: `{"schema": 1, "initialized": false, "error": "not inside a git repository"}`
- with an invalid `--store` or `FIELDBOOK_STORE`: `{"schema": 1, "initialized": false, "error": ...}`, where `error` says what is wrong with the path
- with any other error, such as an invalid `--targets`, `--rules` or `FIELDBOOK_RULES` value or a store holding a symlink: `{"schema": 1, "initialized": ..., "error": ...}`

| Field | Meaning |
|---|---|
| `schema` | Version of this format; bumped when a field is renamed or removed |
| `initialized`, `root`, `store` | Whether the store exists, the repository root, the store path relative to it |
| `bank_dir`, `memory_index`, `sources_file` | Paths relative to the root |
| `tokens` | `always_loaded` (00-overview.md with full rules, 0 with lean rules, which import nothing from the bank) and `total` estimates, at four characters per token |
| `bank[]` | Every bank file: `file`, `path`, `tokens`, `unfilled` (count of `TODO:enrich`), `stale` (null or a reason) |
| `stale[]` | `{section, reason}`, reason one of `sources`, `edited`, `unrecorded` |
| `unfilled[]` | `{file, sections}` for files with narrative still to write |
| `hooks` | `binary` (whether the binary exists), `binary_path`, and `hooks[]`, one object per git hook: `hook`, `path`, `installed`, `store`, `current` (installed for this store). The per-hook list is nested, so it is read as `hooks.hooks[]` |
| `rules` | `mode` (`full` or `lean`), `requested` (the explicit list or null), `agents`, `targets` (configured files), `missing` |
| `findings[]` | `{level, message, fixable}`, the same findings the text report shows |
| `summary` | Counts of `errors`, `warnings` and `notes` |

## How the write path works

The agent writes reasoning **before** the commit exists. A post-commit
hook has the commit but **no** reasoning. Neither writer holds both
halves, so the work is split across two hooks.

`prepare-commit-msg` stamps the open task into a trailer:

```
Fieldbook-Task: t-5pgweh
```

`post-commit` reads that trailer, finds the entry, appends the commit and
the diff stat, and runs redaction. Neither hook can fail a commit. A hook
that blocks a commit is a hook that gets deleted, and a deleted hook
records nothing at all.

The hooks check only the parts of the store they read and write
(`config.yml`, `.state.json`, `logs/` and the entries in `logs/hot/`), so
a link elsewhere in the store does not stop recording. A link or folder at
the lock path, which can arrive with a pull, is removed without being
followed. Any other problem stops recording with one line on stderr, and
the commit goes ahead.

`post-commit` waits at most one second for the store lock. If another
fieldbook command holds it, the commit is queued in the git directory
(`git rev-parse --git-path fieldbook-queue`, never committed) and
recorded, in order, by the next commit or the next `sync`. Recording a
commit an entry already lists changes nothing, and an entry whose text
would not change is not rewritten.

## One entry per task, not per commit

Reasoning lives at the level of a branch or a pull request. Commits are
mechanical, and an agent cannot name a file after a commit that does not
exist yet.

Keying on a task also means a **squashed merge** collapses ten commits
without losing anything, and a **rebase** rewrites every SHA without
orphaning an entry. Two people on parallel branches never touch the same
file, so the log produces no merge conflicts. A shared append-only log
would conflict on every merge.

## What survives with no model at all

Exact, from static analysis and git, with a source beside each detailed fact:

- Stack and versions, parsed from manifests
- Module map and import graph
- Project identity (from `package.json`, or `[project]` / `[tool.poetry]` in `pyproject.toml`) and README purpose
- Entry points (including `pyproject.toml` console scripts), environment variable names, scripts and HTTP routes, with Express and Fastify mount prefixes resolved
- Prisma, SQLAlchemy, Django, TypeORM, Sequelize and Drizzle models
- Prisma, Alembic and conventional migration histories; GraphQL and OpenAPI contracts
- Queue and cron workers, feature flags, and workspace package summaries
- Test tooling, CI, containers and common infrastructure files
- TODO/FIXME counts, current branch, recent task logs and git activity
- Capped Mermaid module, request-flow, package and entity diagrams
- Conventions, read out of eslint, prettier, ruff, editorconfig, tsconfig
- Churn, ownership and commit-message conventions
- Every mechanical field on a task entry

Scanner inferences, such as a folder's likely role or a file that appears to
contain a job, are labelled `inferred`. The prose *why* and rejected
alternatives need a person or model. The interview supplies that context in
the user's own words.

## Secrets

Generated bank text and hook-written narrative are redacted before writing.
Known patterns are replaced with `[REDACTED:aws-key]`, so the fact of the
change survives and the value does not. `doctor` re-scans existing logs,
so a pattern added later still catches an old entry.

Known GitHub, GitLab, Azure, npm, Docker, cloud, authorization and connection
credential formats are rewritten. Uncontextualized high-entropy strings are
**reported, not rewritten** because hashes, assets and URLs otherwise create
too many false positives.

## Crash and concurrency safety

Bank and log files are written to a sibling temporary file and atomically
renamed into place. Repository-scoped locking protects shared read-modify-write
operations such as ADR numbering, digest appends, sync and post-commit entry
updates. A lock left by a process that has died is reclaimed at once,
and any lock older than two minutes is treated as stale; a lock path that
is a directory or another non-file is cleared rather than waited on.
Commands other than the hook wait up to ten seconds for the lock and then
fail with a message. `doctor` reports a lock path that is not a regular
file. `prune` takes the lock only for its writes, not while you review
entries, and like the repairs `doctor` offers, it reads each entry again
under the lock and changes only what it decided; an entry flagged durable
after prune selected it is left as it is. In a shallow or partial clone,
or one with grafts, `doctor` reports commits it cannot find but never
unlinks them, since they may only be unfetched. Frontmatter serializes every string as an explicit YAML string, so
commit ids such as `89646e6`, dates, versions and numeric branch names cannot
be reinterpreted as numbers or timestamps. `sync` repairs the old short-SHA
failure only when the corrupted value maps to a real commit in that repository.
Frontmatter keys fieldbook does not know are kept on every rewrite.
`durable` accepts `true`, `yes` and `on` (and `false`, `no`, `off`) in any
case; an entry whose `durable` value is anything else is never pruned,
and `doctor` lists it. Frontmatter that expands past ten thousand nodes
through YAML aliases is treated as malformed.

If `config.yml` does not parse, commands warn and use the defaults for
that run, but `sync` leaves the file as it is and `prune` refuses to run,
since the default retention could delete logs kept for longer. `doctor`
reports the error. `sync` rewrites `config.yml` only when a saved value
actually changes, so comments in it survive.

Retention day values and `prune --days` must be integers from 1 to 36500.
Prune leaves tracked task files with uncommitted changes hot unless
`--include-dirty` is passed.

## Loading budget

Only `<store>/bank/00-overview.md` is imported by the managed rules. The
generated `memory-index.md` reports its current token estimate and lists every
other bank file with a summary and estimate, so agents can load details only
when needed.

## Narrative workflow

`init` creates explicit `TODO:enrich` prompts for product users and problems,
key flows, architecture intent, active work, next steps, and known failures.
Scanned evidence sits in managed blocks beside those prompts. Agents replace
the prompts with code-backed prose, marking reconstructed claims `inferred`.
`pending` lists unfinished task entries and bank pages; `doctor` reports the
same queue. The injected rules require an agent to update active work at task
end, record rejected alternatives when a decision is made, and append reusable
failure lessons to `13-errors.md`. A durable task entry remains protected from
automatic pruning until it is reviewed or promoted.

## Not in v1

- `stats` and `export`. Both need weeks of real logs before their output
  means anything.
- Published installers or package-manager channels.
- Per-package banks. One bank remains at the repository root, with generated
  per-package summaries and a package dependency diagram.
- Tree-sitter. The import graph comes from Bun's own transpiler for
  JavaScript and TypeScript and from regex elsewhere, which removed the
  only unknown that could have forced a redesign.
- Cloud sync. The storage boundary is kept clean; the abstraction is not
  built yet.

## Development

```bash
bun install
bun test          # unit and full lifecycle tests against real git
bun run build     # compile a standalone binary into dist/
bun x tsc --noEmit
```

MIT.

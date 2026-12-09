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
    ├── bank/                  ← PERMANENT. never pruned.
    │   ├── 00-overview.md     ← imported into your rules; the page always read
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
| `sync` | Rescan, refresh generated blocks, reinject rules |
| `log --new` | Start a task entry. `--close` finishes it |
| `search <q>` | Query the bank and the logs, ranked. `--json` |
| `pending` | Task entries and bank sections still missing narrative |
| `prune` | Retire expiring entries. `--dry-run`, `--auto` |
| `promote <id>` | Lift one decision into the bank now |
| `doctor` | Find drift and offer repairs. `--fix` |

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
- Project identity and README purpose
- Entry points, environment variable names, scripts and HTTP routes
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
updates. Frontmatter serializes every string as an explicit YAML string, so
commit ids such as `89646e6`, dates, versions and numeric branch names cannot
be reinterpreted as numbers or timestamps. `sync` repairs the old short-SHA
failure only when the corrupted value maps to a real commit in that repository.

## Loading budget

Only `.fieldbook/bank/00-overview.md` is imported by the managed rules. The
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

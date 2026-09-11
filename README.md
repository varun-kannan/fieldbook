# fieldbook

A repository that keeps its own memory. Agents read it before working and
write to it after, and it prunes itself so it never becomes the junk
drawer nobody opens.

```bash
bunx fieldbook init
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
another attaches the commit and strips a connection string out of the
diff.

**March, week three.** Someone commits by hand at the end of a long day
and writes nothing. The hook does not block them. It records what it can
prove and leaves the *why* blank rather than inventing it. The next agent
session reconstructs what it can and marks the result `inferred`, so a
reader can always tell reconstructed reasoning from the real thing.

**April.** Sixty entries cross the thirty-day line. Fifty-four were
routine and collapse into digest lines with nobody asked. Six carry the
durable flag. The review is six items long, so it gets done.

**September.** A new person sees Redis running for one service and thinks
it is an unnecessary dependency. They open an agent session to remove it.
The agent has already read the bank, and before touching anything it
surfaces this:

```
### ADR-001 — Redis for session cache
**Status:** active · promoted from t-5pgweh on 2026-03-03

We run three pods behind a load balancer. In-process sessions broke
whenever a request landed on a different pod than the login.

- Rejected node-cache: no cross-process sharing, which is the entire
  problem we were solving.
- Rejected sticky sessions: couples session correctness to
  load-balancer config we do not control.
```

The two days they were about to spend rediscovering March are never
spent. That is the entire product.

**The part that is easy to miss.** Nobody maintained any of this. The
interview happened once. Every entry after that was written by the thing
making the change, or by a hook that never asked. Across seven months the
only human decisions were six choices in April.

---

## Two guarantees

Every design decision below follows from these.

**Git already holds the diffs.** The task log is only the narrative layer
on top. Over-pruning can lose commentary, never code. This is what makes
aggressive pruning safe.

**The bank is never pruned.** Only logs expire. Logs are a fast-moving
stream; the bank is slow, curated and permanent.

## Install

| Channel | Command | For |
|---|---|---|
| npm | `bunx fieldbook init` | Bun users, nothing to install |
| Binary | `curl -fsSL fieldbook.dev/install \| sh` | Everyone else, no runtime needed |

`init` also places a binary in `~/.fieldbook/bin` so the git hooks can
call it by absolute path. Hooks never resolve a package or touch the
network: that cost would land on every single commit.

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
| `pending` | Entries still missing a narrative |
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

Exact, from static analysis and git:

- Stack and versions, parsed from manifests
- Module map and import graph
- Entry points, environment variables, scripts
- Conventions, read out of eslint, prettier, ruff, editorconfig, tsconfig
- Churn, ownership and commit-message conventions
- Every mechanical field on a task entry

Genuinely needs a model: the prose *why*, rejected alternatives, and
digest summarisation. The interview closes most of that gap, because that
is you supplying the why in your own words with no model involved.

## Secrets

Redaction runs before anything reaches disk, never as cleanup afterwards.
Known patterns are replaced with `[REDACTED:aws-key]`, so the fact of the
change survives and the value does not. `doctor` re-scans existing logs,
so a pattern added later still catches an old entry.

High-entropy strings are **reported, not rewritten**. Entropy scoring
over any long string flags every git SHA, every base64 asset and every
URL in ordinary prose. A redactor that mangles prose is a redactor people
switch off, and then nothing is redacted at all.

## Performance

Measured on an M-series Mac with the compiled binary:

| | median |
|---|---:|
| binary start-up | 20 ms |
| `prepare-commit-msg` | 32 ms |
| `post-commit` | 61 ms |

Start-up is the reason for Bun. The rest is two `git show` calls and a
file rewrite. The compiled binary is around 61 MB because it embeds the
runtime, which is the honest cost of needing no runtime installed.

## Not in v1

- `stats` and `export`. Both need weeks of real logs before their output
  means anything.
- Homebrew and Scoop. The npm and binary channels already reach everyone,
  and each package definition needs a fresh checksum every release.
- Monorepo routing. The per-package layout is right; cross-package commit
  routing is a feature on its own.
- Tree-sitter. The import graph comes from Bun's own transpiler for
  JavaScript and TypeScript and from regex elsewhere, which removed the
  only unknown that could have forced a redesign.
- Cloud sync. The storage boundary is kept clean; the abstraction is not
  built yet.

## Development

```bash
bun install
bun test          # 52 tests, including a full lifecycle against real git
bun run build     # compile a standalone binary into dist/
bun x tsc --noEmit
```

MIT.

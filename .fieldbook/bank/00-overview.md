# fieldbook

This file is imported into your agent rules, so it is the one page every
agent session reads before touching code. Keep it short enough to stay read.

## What this is

A CLI that gives a repository a persistent, self-maintaining memory. Agents
read a curated bank before working and append a task entry after, and the
store prunes itself so it never becomes the 40 MB junk drawer nobody opens.

## Who uses it

Developers working with AI coding agents. Installed per repository; the
agents are the primary readers and writers, and a person is asked for a
decision roughly once a month, at prune time.

## Before you change anything

**Do not touch:** the guarantee that a git hook can never fail a commit.
Every path in `src/hooks/run.ts` swallows its errors, and `cli.ts` wraps
the whole `hook` command in a try/catch that always exits zero. A hook
that blocks a commit gets deleted, and a deleted hook records nothing at
all. If you add a code path there, it returns quietly or it does not ship.

**Second:** curated prose must never be written inside a generated
managed block. `sync` rewrites those blocks wholesale. Interview answers
and anything a person writes belong outside them. See ADR-001.

**What newcomers break first:** assuming one entry equals one commit. It
does not. One entry is one TASK and accumulates every commit until the
task is closed. `openTask()` is keyed on `closed`, not on whether any
commits are attached yet.

<!-- BEGIN fieldbook:generated:overview -->
## Shape of the code

Mostly TypeScript. 37 files scanned, organised into `src/commands`, `src`, `src/scan`, `src/util`, `src/logs`, `src/hooks`.
1 commits in the last 12 months.
Full module map in `01-architecture.md`.

## How to record your work

After making a change, append a task entry to `.fieldbook/logs/hot/`.
One file per task, not per commit. Frontmatter first, then the sections:

```yaml
---
id: t-xxxxxx        # fieldbook log --new prints one
title: short summary
branch: feat/whatever
origin: witnessed   # you were there; "inferred" means reconstructed later
durable: false      # true if this carries a decision worth keeping forever
---
```

Set `durable: true` when the change embeds a real decision, including
what you rejected and why. That flag is the only thing that lifts your
reasoning into this bank before the entry expires.

If anything you learn contradicts this bank, update the bank.
<!-- END fieldbook:generated:overview -->

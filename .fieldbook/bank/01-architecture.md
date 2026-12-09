# Architecture

How the pieces fit together, and why they are divided this way.

## How the pieces fit

Strictly layered, and the module table below shows the layering holding:
`src/util` is imported by eight modules and imports nothing, `src/commands`
imports everything and is imported by one.

- **`src/util`** is the floor. Terminal output, frontmatter, managed
  blocks, git. It imports nothing else in the project and must stay that
  way, because the hooks depend on it and the hooks must stay fast.
- **`src/scan` and `src/git`** are pure readers. They never write.
- **`src/logs` and `src/bank`** own the two halves of the store. `logs`
  expires; `bank` does not. Nothing else writes to either.
- **`src/hooks`** is the only module on a latency budget. It runs on every
  commit. Two `git show` calls and one file rewrite, and no more.
- **`src/commands`** is the only place that talks to a person. Everything
  below it is silent and returns data.

What must never cross: `src/util` must not import upward, and nothing
outside `src/logs` may delete an entry.

<!-- BEGIN fieldbook:generated:architecture -->
## Module map

| Module | Files | Depends on | Depended on by | Commits |
|---|---:|---|---:|---:|
| `.claude` | 65 | - | 0 | 0 |
| `src/commands` | 8 | `src`, `src/bank`, `src/git`, `src/hooks`, `src/logs`, `src/rules`, `src/scan`, `src/util` | 2 | 6 |
| `src` | 5 | `src/commands`, `src/hooks`, `src/logs`, `src/util` | 4 | 4 |
| `src/scan` | 5 | - | 3 | 3 |
| `src/util` | 5 | - | 8 | 3 |
| `src/logs` | 3 | `src/util` | 4 | 4 |
| `test` | 3 | `src`, `src/commands`, `src/git`, `src/hooks`, `src/logs`, `src/scan`, `src/util` | 0 | 5 |
| `src/hooks` | 2 | `src`, `src/logs`, `src/util` | 3 | 5 |
| `src/git` | 1 | `src/util` | 2 | 1 |
| `src/rules` | 1 | `src/util` | 1 | 3 |
| `src/bank` | 1 | `src`, `src/scan`, `src/util` | 1 | 5 |
| `scripts` | 1 | - | 0 | 1 |

**Entry points:** `src/cli.ts`, `src/indexer.ts`

**Where the work happens:** `(root)` (6), `src/commands` (6), `src/bank` (5), `src/hooks` (5), `test` (5). Churn is the honest signal for which parts of this repo are actually alive.

## Who to ask

| Area | Most commits | Share |
|---|---|---:|
| `(root)` | varun-kannan | 100% |
| `src/bank` | varun-kannan | 100% |
| `src/commands` | varun-kannan | 100% |
| `src/hooks` | varun-kannan | 100% |
| `src` | varun-kannan | 100% |
| `src/logs` | varun-kannan | 100% |
| `src/rules` | varun-kannan | 100% |
| `src/scan` | varun-kannan | 100% |



## Environment

- `FIELDBOOK_DEBUG`
- `FIELDBOOK_HOME`
- `NO_COLOR`
- `PORT`
- `TERM`
- `USER`
<!-- END fieldbook:generated:architecture -->

# System patterns

Routes, data, jobs, services, and diagrams proved from repository files.

<!-- BEGIN fieldbook:generated:system-patterns -->
## HTTP routes

- GET /widgets _[source: `test/units.test.ts`]_
- GET /:id _[source: `test/units.test.ts`]_
- GET /{id} _[source: `test/units.test.ts`]_

## Data models

_No data models detected._

## Schema contracts

_Nothing detected._

## Migration history

_No migrations detected._

## Queues and jobs

- src/commands/doctor.ts _[inferred from: `src/commands/doctor.ts keyword match`]_
- src/commands/init.ts _[inferred from: `src/commands/init.ts keyword match`]_
- src/logs/pending.ts _[inferred from: `src/logs/pending.ts keyword match`]_
- src/scan/details.ts _[inferred from: `src/scan/details.ts keyword match`]_
- src/bank/write.ts _[inferred from: `src/bank/write.ts keyword match`]_
- .claude/worktrees/modest-lovelace-43c776/src/commands/doctor.ts _[inferred from: `.claude/worktrees/modest-lovelace-43c776/src/commands/doctor.ts keyword match`]_
- .claude/worktrees/modest-lovelace-43c776/src/commands/init.ts _[inferred from: `.claude/worktrees/modest-lovelace-43c776/src/commands/init.ts keyword match`]_
- .claude/worktrees/modest-lovelace-43c776/src/logs/pending.ts _[inferred from: `.claude/worktrees/modest-lovelace-43c776/src/logs/pending.ts keyword match`]_
- .claude/worktrees/modest-lovelace-43c776/test/lifecycle.test.ts _[inferred from: `.claude/worktrees/modest-lovelace-43c776/test/lifecycle.test.ts keyword match`]_
- .claude/worktrees/pensive-borg-4baa98/src/commands/doctor.ts _[inferred from: `.claude/worktrees/pensive-borg-4baa98/src/commands/doctor.ts keyword match`]_
- .claude/worktrees/pensive-borg-4baa98/src/commands/init.ts _[inferred from: `.claude/worktrees/pensive-borg-4baa98/src/commands/init.ts keyword match`]_
- .claude/worktrees/pensive-borg-4baa98/src/logs/pending.ts _[inferred from: `.claude/worktrees/pensive-borg-4baa98/src/logs/pending.ts keyword match`]_
- .claude/worktrees/pensive-borg-4baa98/test/lifecycle.test.ts _[inferred from: `.claude/worktrees/pensive-borg-4baa98/test/lifecycle.test.ts keyword match`]_
- test/units.test.ts _[inferred from: `test/units.test.ts keyword match`]_
- test/units.test.ts _[source: `test/units.test.ts`]_
- test/lifecycle.test.ts _[inferred from: `test/lifecycle.test.ts keyword match`]_

## Feature flags

- src/scan/details.ts _[inferred from: `src/scan/details.ts feature flag signature`]_
- src/bank/write.ts _[inferred from: `src/bank/write.ts feature flag signature`]_
- test/units.test.ts _[inferred from: `test/units.test.ts feature flag signature`]_

## Workspace packages

- `.claude/worktrees/modest-lovelace-43c776` (fieldbook): scripts dev, test, build, build:all; dependencies none
- `.claude/worktrees/pensive-borg-4baa98` (fieldbook): scripts dev, test, build, build:all; dependencies none

## External services and frameworks

_Nothing detected._

## Module flow

```mermaid
flowchart TD
  m0[".claude<br/><small>65 files</small>"]
  m1["src/commands<br/><small>8 files</small>"]
  m2["src<br/><small>5 files</small>"]
  m3["src/scan<br/><small>5 files</small>"]
  m4["src/util<br/><small>5 files</small>"]
  m5["src/logs<br/><small>3 files</small>"]
  m6["test<br/><small>3 files</small>"]
  m7["src/hooks<br/><small>2 files</small>"]
  m8["src/git<br/><small>1 files</small>"]
  m9["src/rules<br/><small>1 files</small>"]
  m10["src/bank<br/><small>1 files</small>"]
  m11["scripts<br/><small>1 files</small>"]
  m1 --> m2
  m1 --> m10
  m1 --> m8
  m1 --> m7
  m1 --> m5
  m1 --> m9
  m1 --> m3
  m1 --> m4
  m2 --> m1
  m2 --> m7
  m2 --> m5
  m2 --> m4
  m5 --> m4
  m6 --> m2
  m6 --> m1
  m6 --> m8
  m6 --> m7
  m6 --> m5
  m6 --> m3
  m6 --> m4
  m7 --> m2
  m7 --> m5
  m7 --> m4
  m8 --> m4
  m9 --> m4
  m10 --> m2
  m10 --> m3
  m10 --> m4
```

## Entity relationships

```mermaid
erDiagram
  %% No data models detected.
```
<!-- END fieldbook:generated:system-patterns -->

# Security

Review pointers from dependencies and code signatures. These are facts and flags, not verdicts.

<!-- BEGIN fieldbook:generated:security -->
## Configuration names

Values are never copied.

_Nothing detected._

## Review pointers

- Review src/rules/inject.ts: touches crypto, subprocess, or raw SQL _[source: `src/rules/inject.ts keyword match`]_
- Review src/logs/entry.ts: touches crypto, subprocess, or raw SQL _[source: `src/logs/entry.ts keyword match`]_
- Review src/scan/details.ts: touches crypto, subprocess, or raw SQL _[source: `src/scan/details.ts keyword match`]_
- Review src/bank/write.ts: touches crypto, subprocess, or raw SQL _[source: `src/bank/write.ts keyword match`]_
- Review src/util/fs.ts: touches crypto, subprocess, or raw SQL _[source: `src/util/fs.ts keyword match`]_
- Review .claude/worktrees/modest-lovelace-43c776/src/rules/inject.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/modest-lovelace-43c776/src/rules/inject.ts keyword match`]_
- Review .claude/worktrees/modest-lovelace-43c776/src/logs/entry.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/modest-lovelace-43c776/src/logs/entry.ts keyword match`]_
- Review .claude/worktrees/modest-lovelace-43c776/src/bank/write.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/modest-lovelace-43c776/src/bank/write.ts keyword match`]_
- Review .claude/worktrees/pensive-borg-4baa98/src/rules/inject.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/pensive-borg-4baa98/src/rules/inject.ts keyword match`]_
- Review .claude/worktrees/pensive-borg-4baa98/src/logs/entry.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/pensive-borg-4baa98/src/logs/entry.ts keyword match`]_
- Review .claude/worktrees/pensive-borg-4baa98/src/bank/write.ts: touches crypto, subprocess, or raw SQL _[source: `.claude/worktrees/pensive-borg-4baa98/src/bank/write.ts keyword match`]_

## CI and infrastructure

- Package manager: Bun _[source: `bun.lock`]_
<!-- END fieldbook:generated:security -->

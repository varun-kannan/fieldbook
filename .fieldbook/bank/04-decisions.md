# Decisions

Architecture decision records. Entries arrive here two ways: written by
hand, or promoted out of an expiring task log. Promotion is the point of
the retention system.

<!-- BEGIN fieldbook:generated:decisions-header -->
Records below are append-only. Each one carries a status and, where it
came from a task log, a pointer back to the task it was promoted from.

Format: `### ADR-NNN: title`, then status, then the decision and what
was rejected. Do not delete records. Supersede them with a new one and
mark the old one superseded.
<!-- END fieldbook:generated:decisions-header -->

### ADR-001: Run pre-existing hooks in a preserving wrapper

**Status:** active, recorded on 2026-12-09

Fieldbook runs an existing hook body in a subshell, preserves its exit status,
then runs the managed Fieldbook block. This keeps hooks that rewrite commit
messages or exit early effective while ensuring an early `exit` or `exec`
cannot make Fieldbook unreachable.

- Rejected appending the managed block to the existing file because an early
  exit skips it.
- Rejected an `EXIT` trap because an existing hook can replace the trap.

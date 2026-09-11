# Glossary

Domain terms that mean something specific in this codebase. An agent that
guesses these guesses wrong.

**Bank.** The permanent half of the store, in `.fieldbook/bank/`. Never
pruned. Curated. Read by every agent session.

**Log / task entry.** The ephemeral half, in `.fieldbook/logs/hot/`. One
file per task. Expires after 30 days.

**Task.** One unit of work, usually one branch. Holds many commits. Not a
synonym for commit anywhere in this codebase.

**Durable.** A frontmatter flag meaning this entry carries a decision
worth keeping forever. The only thing that triggers a human review at
prune time, and the only thing that gets promoted.

**Promotion.** Lifting a decision out of an expiring entry into
`bank/04-decisions.md` as an ADR, before the entry is deleted. The single
purpose of the retention system.

**Digest.** A one-line summary of a retired entry, in a monthly rollup.
Roughly ten times smaller, still greppable.

**Witnessed vs inferred.** `origin: witnessed` means the agent that made
the change wrote the reasoning. `origin: inferred` means it was
reconstructed afterwards from the diff. A confident wrong guess is worse
than a blank, so the two are never conflated.

**Managed block.** A BEGIN/END marker pair. Everything fieldbook writes
into a file you also own lives between them, and rewrites touch nothing
else.

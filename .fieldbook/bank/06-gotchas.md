# Gotchas

Landmines. Things that look wrong and are not, and things that look fine
and are not.

## Hooks must never fail a commit

`src/hooks/run.ts` returns quietly on every error path, and the `hook`
case in `src/cli.ts` always exits zero. This looks like sloppy error
handling and is not. It is the single most load-bearing constraint in the
project.

## `section()` needs its line anchor

`(?:^|\n)##\s+heading` in `src/logs/digest.ts`. An earlier version used
`^` with no `m` flag, which only ever matched a heading at the very start
of the body. Every section except the first silently read as empty, so
every entry looked unenriched and every promoted ADR came out blank. The
failure was completely silent. There is a test for it.

## The store is excluded from its own records

`withoutStore()` in `src/hooks/run.ts` strips `.fieldbook/` paths out of
a commit before recording it. Without it, the commit that first adds the
store swamps its own entry with a file list of the whole bank.

## Task ids are random, not sequential

A shared counter collides across branches, and a collision means two
files with the same name, which is the merge conflict this layout exists
to prevent. `l`, `o`, `0` and `1` are excluded from the alphabet.

## index.json is gitignored on purpose

It is fully derivable and rebuilt on demand. Committing a generated index
would conflict on every merge.

## The enrichment queue is derived, not stored

There is no queue file. An entry is pending if its `## Why` is empty.
A stored queue would be a second source of truth, would conflict on
merges, and would dirty the working tree after every commit.

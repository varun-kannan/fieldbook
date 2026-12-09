# Agent rules

Instructions for any AI agent working in this repository.

<!-- BEGIN fieldbook:rules -->
## Project memory

@.fieldbook/bank/00-overview.md

The file above is this repository's memory. The direct import loads it
before work starts. The rest of the bank lives in
`.fieldbook/bank/` and is worth reading when a change touches
architecture, conventions or a past decision.

**Before changing anything:** check `.fieldbook/bank/04-decisions.md` for
a decision that already covers what you are about to do. Contradicting a
recorded decision without saying so is the specific failure this exists
to prevent.

**After changing anything:** append a task entry to
`.fieldbook/logs/hot/`. One file per task, not per commit. Record what
changed, why, what you decided, and what you rejected. `fieldbook log
--new` prints a correctly-shaped file to fill in.

Set `durable: true` in the entry frontmatter when the change embeds a
decision that will still matter in six months. The flag keeps the entry
hot until someone chooses whether to promote it into the permanent bank.

**Keep narrative current:** at task end, fill relevant `TODO:enrich`
sections in product context, active work, features, and pitfalls. When a
decision is made, record rejected alternatives in `04-decisions.md` or
the durable task entry. When a failure teaches a reusable lesson, append it
to `13-errors.md`. Mark anything reconstructed rather than witnessed as
`inferred`.

**If anything you learn contradicts the bank, update the bank.**
<!-- END fieldbook:rules -->

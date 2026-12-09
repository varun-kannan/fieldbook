# Product context

Scanned facts are inside the managed block. Replace each prompt below with code-backed narrative. Mark uncertain statements `inferred`.

## Who uses this and what problem do they have?

<!-- TODO:enrich -->
_Agent: fill this from the code and task history; mark inferred claims._

## What are the key user flows?

<!-- TODO:enrich -->
_Agent: fill this from the code and task history; mark inferred claims._

## What outcomes and constraints define success?

<!-- TODO:enrich -->
_Agent: fill this from the code and task history; mark inferred claims._

<!-- BEGIN fieldbook:generated:product-context -->
## Evidence to start from

- A repository that keeps its own memory. Agents read it before working and write to it after, and it prunes itself so it never becomes the junk drawer nobody opens. _[source: `README.md`]_

Detected routes:

- GET /widgets _[source: `test/units.test.ts`]_
- GET /:id _[source: `test/units.test.ts`]_
- GET /{id} _[source: `test/units.test.ts`]_
<!-- END fieldbook:generated:product-context -->

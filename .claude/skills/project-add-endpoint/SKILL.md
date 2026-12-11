---
name: project-add-endpoint
description: Add or change an HTTP endpoint in this project the way its existing routes, handlers and tests are written. Use when adding a route or API test.
---
<!-- ai-dotfiles:project-skill. Generated from the project files and memory bank; rewritten when they change. Delete this line to keep your edits. -->

# Add an HTTP endpoint

Route files, with routes as written in each (a mounted router's paths are relative to its mount):
- `test/units.test.ts`: GET /widgets, GET /:id, GET /{id}

Tests: `test/units.test.ts` is the one to copy.

Steps:
1. Read `test/units.test.ts` and add the route there, or in a new file beside it written the same way.
2. Add a test like `test/units.test.ts`, then run `bun run test`.

Every detected route: `.fieldbook/bank/08-system-patterns.md`.

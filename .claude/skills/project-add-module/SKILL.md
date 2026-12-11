---
name: project-add-module
description: Add a new CLI command to this project following the existing ones in src/commands/. Use when creating a CLI command.
---
<!-- ai-dotfiles:project-skill. Generated from the project files and memory bank; rewritten when they change. Delete this line to keep your edits. -->

# Add a CLI command

CLI commands live in `src/commands/` (8 files), for example `src/commands/doctor.ts` and `src/commands/init.ts`.

Commands are registered in `src/cli.ts`.

Steps:
1. Read `src/commands/doctor.ts` and create the new CLI command beside it in the same shape: file name, exports, structure.
2. Add it to `src/cli.ts` like the others.
3. Run `bun run test`.

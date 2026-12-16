# Setup

Run commands from the project root. For a local installation, use your package runner, such as
`npx arc` or `pnpm exec arc`.

## Initialize the Project

1. Check `package.json` for `agentsrc`. If missing, install it as a dev dependency with the
   project's package manager. For npm, run `npm install --save-dev agentsrc`.
2. If `.agents/agents.toml` exists, skip initialization. Otherwise, inspect imports with
   `arc init --list`, then create the manifest with `arc init --yes`. Include `--skill <name>` or
   `--mcp <name>` for each requested import.
3. For project-authored skills outside the import list, run `arc guide skills` and follow Local
   Skills.
4. If you imported MCP servers, preview replacements with `arc mcp install --force --dry-run`. Run
   `arc mcp install --force` only after confirming every replacement.
5. Review `arc sync --dry-run` before running `arc sync`. Resolve conflicts without overwriting
   unrelated settings. Keep credentials out of shared files.

## Configure Git Hooks

Follow the project's hook conventions. Add `arc sync --yes --no-update --no-ci` once to each of
`post-checkout` and `post-merge`. Edit the hook manager's source configuration and preserve existing
commands and their exit behavior.

Use the same runner as other project hooks, such as `pnpm exec arc` or `yarn arc`. If the hook
manager puts local binaries on `PATH`, use `arc` directly.

If dependencies are missing in a fresh worktree, skip sync without downloading packages. Run
`arc sync` once after installing dependencies.

If the project has no hook convention, document the manual command instead. Leave global hooks,
`core.hooksPath`, and package lifecycle scripts unchanged.

## Update Agent Instructions

Check `AGENTS.md`, `CLAUDE.md`, and `.claude/CLAUDE.md` for existing instructions, imports, and
symlinks. Follow the project's conventions.

- If one file exists, update it. If none exists, create `AGENTS.md`.
- If one file imports or points to another, edit the shared source once.
- If the files are independent, keep shared guidance in `AGENTS.md` and point to that section from
  `CLAUDE.md`. Preserve agent-specific instructions and avoid circular references.

Adapt this example to the project's package runner.

```md
## Skills and MCP Servers

When changing skills or MCP servers, consult `npx arc guide`. If a configured skill or server is
missing, run `npx arc sync`.
```

## Verify the Setup

Run `arc skills list` and `arc mcp list`. Check `arc sync --no-update --dry-run` for remaining
changes. Review the diff for duplicate commands, unintended imports, and secrets. Report any skipped
setup steps and how to resolve them.

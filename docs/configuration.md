# Configuration

Use `.agents/agents.toml` to share skills and MCP servers with your team. For a new project, run
`arc guide setup`.

## Choose Where to Save Settings

| Who needs the settings?                 | Manifest                      | How to edit it              |
| --------------------------------------- | ----------------------------- | --------------------------- |
| Everyone on the project                 | `.agents/agents.toml`         | Run commands in the project |
| Only you in this checkout               | `.agents/agents.local.toml`   | Add `--local`               |
| You across projects                     | `~/.agents/agents.toml`       | Add `--global` or `-g`      |
| Only you, separate from shared dotfiles | `~/.agents/agents.local.toml` | Add `--global --local`      |

Arc searches the current directory and its parents for a shared manifest, local manifest, or local
lockfile. It uses the nearest match or defaults to the current directory.

Project and global settings are independent. Run `arc sync` for the project and `arc sync -g` for
global settings. Each command applies both manifests in its scope.

## Define Project Settings

```toml
agents = ["claude-code", "codex"]

[skills]
web-design-guidelines = "vercel-labs/agent-skills"

[mcp.context7]
package = "npm:@upstash/context7-mcp"
```

All fields are optional. Run `arc guide skills` for skill sources and versions or `arc guide mcp`
for server settings.

## Apply Changes

After editing a manifest or pulling changes, preview the plan, then apply it.

```bash
arc sync --dry-run
arc sync
```

Use `arc sync --no-update` to skip skill update checks. Arc may still download missing files or
remote manifests. For verification and installs in CI, run `arc guide ci`.

## Agent Selection

Omit `agents` to use detected agents. Set it to a list of IDs to choose specific agents, or `[]` to
select none. An entry's own list replaces the project list.

```toml
agents = ["claude-code", "codex"]

[mcp.context7]
package = "npm:@upstash/context7-mcp"
agents = ["codex"]
```

Supported IDs are `claude-code`, `codex`, `opencode` (OpenCode v2), `antigravity`, `pi`, `oh-my-pi`,
and `t3code`. Run `arc mcp list` to check server compatibility.

For one run, use `arc sync --agent codex`. Repeat `--agent` or separate IDs with commas. The flag
narrows an explicit selection. Without a selection, it chooses the agents directly. Agents that read
the shared skills directory can still see skills installed for another agent.

## Shared Configuration

Use `extends` to reuse a team or personal manifest. Put it before the first table.

```toml
extends = ["../team.toml", "https://example.com/company/agents.toml"]

[skills]
unused-skill = false

[mcp.context7]
package = "npm:@upstash/context7-mcp"
version = "^1"
```

Arc reads the listed files in order, then applies your manifest. A later entry replaces the entire
earlier entry with that name. Repeat any settings you want to keep, including environment variables.
Set a skill or server to `false` to disable an inherited entry.

- Relative paths start at the file that declares them. To include personal settings explicitly, use
  `extends = ["~/.agents/agents.toml"]`.
- Remote manifests may include relative or absolute URLs, but cannot load local files.
- Avoid circular references and keep nesting within eight levels.

When a remote manifest changes, review the differences before accepting them. `--yes` accepts
changes automatically. Frozen checks reject changes to remote pins. If the host is unavailable, Arc
can use a cached copy matching the lockfile.

## Local Configuration

Use `--local` to keep personal additions out of the shared manifest. Project-local settings require
a Git worktree.

```bash
arc skills add ./my-skills --local
arc mcp add --local my-db -- node ./db.js
arc skills list
arc mcp list
```

The lists mark local entries. Use `--local` with `add`, `update`, `remove`, or `install <source>` to
change them. For `arc init`, `-l` means `--list`.

Local manifests inherit the shared agent selection unless you specify another one. They cannot use
`extends`. A skill or server name must be unique across both manifests, even with `--force`. To
share a local entry, move it to the shared manifest, then preview and run `arc sync`.

### Private Files

Arc excludes the local manifest, local locks, and private skills from Git. If Arc refuses to write a
private file, check for tracked or staged files, symlinks, and conflicting ignore rules. Use
`--dry-run` to check your changes first.

For local MCP servers, the agent's configuration file may also contain shared settings. Arc leaves
its Git rules up to you. Except for Claude Code, Git must already ignore the destination and leave
it untracked. If your team tracks it, use `--agent` to select another agent.

Git exclusions apply across worktrees. If a shared skill conflicts with a private path, check other
worktrees for that skill. Run `git worktree prune` if you deleted a worktree manually.

Claude Code shares local servers across worktrees. Edit a server in the project that added it.

## Files to Commit

Commit `.agents/agents.toml` and `.agents/agents.lock` when present. For shared skills, also commit
`skills-lock.json`. Run `arc guide skills` to decide whether to commit installed skills.

Run `arc sync --dry-run --verbose` to see which files would change. Keep local files and credentials
out of Git.

If the shared manifest disappears while its lock still lists installed entries, sync stops. Restore
the manifest to keep those entries. To remove them all, create an empty manifest and review
`arc sync --dry-run` first.

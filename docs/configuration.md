# Configuration

Define project skills and MCP servers in `.agents/agents.toml`. For global configuration, use
`~/.agents/agents.toml` and add `-g` to commands.

```toml
extends = ["https://example.com/team/agents.toml"]
agents = ["claude-code", "codex", "opencode"]

[skills]
web-design-guidelines = "vercel-labs/agent-skills"

[mcp.context7]
package = "npm:@upstash/context7-mcp"
```

All top-level fields are optional. Unknown fields are rejected.

| Field     | Purpose                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `agents`  | Select coding agents; defaults to detection on this machine.                                         |
| `extends` | Reuse manifests from local paths or URLs, in order.                                                  |
| `skills`  | Declare skills by installed name. See [Skills](skills.md) for sources and options.                   |
| `mcp`     | Declare servers by name. See [MCP Servers](mcp.md) for packages, commands, URLs, and authentication. |

## Apply Configuration

After editing the manifest or pulling a teammate's changes, run:

```bash
arc sync
```

`arc install` is an alias for `arc sync`. Both install skills, then MCP servers. They apply the
shared manifest and then the [local manifest](#local-configuration). Use `arc skills install` or
`arc mcp install` to apply only one feature. See the [Skills](skills.md#import-existing-skills) and
[MCP Servers](mcp.md#import-existing-servers) guides to import an existing setup.

## Scope and Flags

Project commands use the nearest ancestor containing `.agents/agents.toml`,
`.agents/agents.local.toml`, or `.agents/agents.local.lock`, or the current directory when none
exists. Global commands use `~/.agents/agents.toml` and `~/.agents/agents.local.toml`.

The `init`, `sync`, `skills`, and `mcp` commands accept these flags:

| Flag                 | Effect                                                             |
| -------------------- | ------------------------------------------------------------------ |
| `-g`, `--global`     | Manage global configuration.                                       |
| `-a`, `--agent <id>` | Limit selected agents. Repeat the flag or use comma-separated IDs. |
| `-y`, `--yes`        | Skip confirmation prompts.                                         |
| `--dry-run`          | Print the plan without changing managed files.                     |

Use `-l` or `--local` on skill and MCP commands that edit the
[local manifest](#local-configuration). For `arc init`, `-l` means `--list` and shows import
candidates. Use `arc init --agent <id>` to target the selected agents for all imports, including
entries found in another agent’s configuration.

`arc usage` has separate options and does not require a manifest. The npm installation provides
`arc` and `agentsrc`; standalone archives also provide `agents`.

## Command Output

`sync`, the skill and MCP change commands, and `arc usage` show their steps and results in a frame,
with one box for each kind of change. Use `--dry-run` to see planned changes. On `sync` and skill
and MCP change commands, use `--verbose` to show affected paths. `list` prints its results to
stdout.

Human-readable change output goes to stderr. Pass `--json` to read a report on stdout with `dryRun`,
`changes`, `warnings`, and `errors`. Use `--yes` to approve changes in a script. An unsuccessful
command still returns a nonzero exit code.

Use `arc init --list --json` for detected agents and import IDs. With `arc init --dry-run --json`,
the planned manifest change includes the generated TOML in `detail`.

## Agent Selection

Supported IDs are `claude-code`, `codex`, `opencode` (OpenCode v2), `antigravity`, `pi`, `oh-my-pi`,
and `t3code`.

An entry's `agents` array replaces the top-level selection for that entry. Without either selection,
agentsrc uses detected agents. `--agent` limits the result; if the manifest has no selection, the
flag selects agents directly. An empty `agents = []` selects no agents.

See [skill installation](skills.md#configuration) for shared skill visibility and
[MCP compatibility](mcp.md#agent-compatibility) for agent-specific limits.

## Shared Configuration

Put `extends` at the top of the manifest, before any tables:

```toml
extends = ["../team.toml", "https://example.com/company/agents.toml"]
agents = ["claude-code", "codex"]

[skills]
unused-skill = false

[mcp.context7]
package = "npm:@upstash/context7-mcp"
version = "^1"
agents = ["codex"]
```

Extended manifests load in array order, followed by your manifest. Later entries replace earlier
entries with the same name in full. The `context7` entry above replaces all inherited fields,
including environment values. An explicit `agents` array also replaces the earlier selection.

Set a skill or MCP entry to `false` to disable an inherited entry:

```toml
[skills]
unused-skill = false

[mcp]
unused-server = false
```

Local `extends` paths resolve relative to the declaring manifest. Remote manifests can extend other
URLs, including relative URLs. They cannot extend local files. Cycles and nesting beyond eight
levels are rejected.

Project configuration does not automatically inherit personal configuration. To reuse a personal
manifest explicitly, add `extends = ["~/.agents/agents.toml"]` to the project manifest.

## Local Configuration

Use the local manifest, `.agents/agents.local.toml`, for skills and MCP servers that only you use in
one checkout. Git does not publish it. Add `--local` (`-l`) to the command that writes:

```bash
arc skills add ./my-skills --local
arc mcp add --local my-db -- node ./db.js
arc skills remove my-skill --local
```

`add`, `update`, `remove`, and `install <source>` accept `--local`. Combine it with `--global`
(`-g`) to use `~/.agents/agents.local.toml` and the agents' global installation paths.

```bash
arc mcp add --global --local my-db -- node /path/to/db.js
```

`sync`, `list`, and `install` without a source cover both manifests in the selected scope. `list`
marks local entries.

The local manifest has the same tables as the shared manifest, but it cannot use `extends`. Without
its own `agents`, it uses the shared `agents`.

A name can be in only one of the two manifests. A command fails if a skill or server name is in
both, even with `--force`. Import and `--force` in the shared manifest never take over a local
entry.

### Private Files

The project local layer needs a Git work tree. Before it writes, agentsrc lists each file that it
creates in the repository's `.git/info/exclude`, which Git does not share:

- `.agents/agents.local.toml`, `.agents/agents.local.lock`, and `.agents/skills-lock.local.json`.
- Each local skill's `.agents/skills/<name>` and `.claude/skills/<name>`.

agentsrc stops, and writes nothing, if Git tracks or stages one of these paths, if a directory on
the way to it is a symbolic link, or if a `.gitignore` rule such as `!/.agents/skills/<name>`
publishes it anyway. The local manifest and its locks must be regular files, not symbolic links. The
same checks apply before agentsrc deletes a local skill or one of its agent copies.

All worktrees of a repository share `.git/info/exclude`. A path stays excluded until no project's
local manifest uses it, in any worktree. A shared skill fails if another project or worktree keeps
its path private. A worktree that you move with `git worktree move` keeps its paths private. A
worktree that you delete without `git worktree remove` keeps them until you run
`git worktree prune`.

When you delete the local manifest or remove an entry from it, `arc sync` removes what the local
lock still owns. It does this before the shared install, so a name that the shared manifest now
declares can move to it. A local entry that is still declared keeps its name: the shared install
fails.

Project local MCP servers go to these places:

| Agent       | Local Destination                                                                    |
| ----------- | ------------------------------------------------------------------------------------ |
| Claude Code | Its local scope, through `claude mcp add-json --scope local`.                        |
| Codex       | `.codex/config.toml`, only when Git already ignores it and does not track it.        |
| OpenCode v2 | The project's OpenCode file, only when Git already ignores it and does not track it. |
| Antigravity | `.agents/mcp_config.json`, only when Git already ignores it and does not track it.   |
| Pi          | `.pi/mcp.json`, only when Git already ignores it and does not track it.              |
| oh-my-pi    | `.omp/mcp.json`, only when Git already ignores it and does not track it.             |

agentsrc does not ignore the Codex, OpenCode, Antigravity, Pi, or oh-my-pi file for you, because the
file can also hold shared servers. If Git does not ignore it, the command fails before it writes.
Ignore the file, or use `--agent` to leave that agent out. `--dry-run` runs the same checks. When a
server moves from the shared manifest to the local one, `arc sync` and `arc mcp install` check both
steps first, so a failed check leaves the shared server in place.

Claude Code keys local servers by the repository's main worktree. All worktrees and project
subdirectories of one repository share them. A server name belongs to the local manifest of the
project that added it, and other projects and worktrees cannot replace or remove it, even with
`--force`. agentsrc also stops when Claude Code's config file or backup directory is in a Git work
tree that does not ignore it: this checkout, another worktree, or another repository. agentsrc
follows symbolic links to find where the file is. A relative `CLAUDE_CONFIG_DIR` is resolved from
the directory where you run `arc`.

Runs in different projects or worktrees of one repository take turns when they change local
ownership or `.git/info/exclude`. A run waits while another one holds `.git/agentsrc/local.lock`.
agentsrc removes a lock that a stopped run on the same machine left. If a run waits for a lock that
no active run holds, delete the file.

If one agent fails while a local server is added, agentsrc keeps ownership of the copies it already
wrote. The next `arc sync` removes them, or a new `add` replaces them.

### Changed Shared Configuration

When a previously locked remote manifest changes, agentsrc shows the changes and asks you to accept
them. Use `--yes` to accept without prompts. Frozen mode rejects added, removed, or changed remote
manifest pins.

If a remote manifest cannot be fetched, agentsrc uses its locked cached copy when available. Without
a cached copy, the command fails; restore network access and try again.

If the shared manifest is missing while the lock still tracks installed entries, Arc stops before
applying changes. Restore the manifest to keep the entries. To remove all shared entries, create an
empty shared manifest and review `arc sync --dry-run` before running `arc sync`.

## Files to Commit

Commit `.agents/agents.toml` and `.agents/agents.lock` when present. Do not commit the
[local files](#private-files). The manifest describes the setup; the lock records managed skill
names, resolved MCP package versions, and remote manifest hashes. Global manifests and `agents.lock`
live under `~/.agents/`.

For skill lock files and installed copies, see
[skill files and ownership](skills.md#files-and-ownership). For generated agent files, see
[MCP configuration](mcp.md#generated-configuration).

## CI

Set `AGENTS_SYNC` to `0`, `false`, or `no` to skip `arc sync` and its frozen check in a CI job. The
command exits successfully without reading the manifest or changing files. Use `1`, `true`, or `yes`
to run sync normally. Values are case-insensitive.

When `CI` is set, `sync` and `install` without a source use frozen mode. You can request it
explicitly:

```bash
arc sync --frozen-lockfile
```

Passing a source to `arc skills install` or `arc mcp install` adds it to the manifest. Both commands
reject an explicit `--frozen-lockfile` with a source.

Frozen mode checks that the manifest, locks, installed skills, and agent entries agree. It fails if
anything needs installing or changing, and does not restore missing files. Commit the installed
files needed by your CI check, or prepare the setup before checking it.

To install on a fresh CI machine, explicitly disable frozen mode:

```bash
arc sync --no-frozen-lockfile --yes
```

This permits file and lock changes. Check the resulting changes if your pipeline requires the
committed setup to stay current.

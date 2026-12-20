# agentsrc

## 0.9.2

### CLI

- **Command help and argument parsing** — Arc now suggests corrections for misspelled flags and
  shows aliases and repeatable options in command help. Existing `--no-` flags still work even when
  help lists only the positive form. ([#42](https://github.com/gerardsoftware/agentsrc/pull/42))

  Arc reports unexpected arguments after `--` instead of silently ignoring them. `mcp add` and
  `mcp install` still forward local commands and their arguments after `--`.

### Installation

- **Standalone runtime** — Arc’s standalone executables now bundle stable Bun 1.5.0 in place of a
  canary build. ([#39](https://github.com/gerardsoftware/agentsrc/pull/39))

### Contributors

[@chenxin-yan](https://github.com/chenxin-yan), [@gerardbalaoro](https://github.com/gerardbalaoro)

## 0.9.1

### Sync

- **Skill update checks across repositories** — Arc now scopes GitHub update-check metadata budgets
  per repository, falls back to a blobless Git tree listing when the GitHub API is rate-limited, and
  clears the update-check spinner before printing warnings.
  ([#36](https://github.com/gerardsoftware/agentsrc/pull/36))

### Installation

- **Windows executable icon** — The standalone Windows executables now show the refreshed Arc icon
  in File Explorer. ([#38](https://github.com/gerardsoftware/agentsrc/pull/38))

### Contributors

[@gerardbalaoro](https://github.com/gerardbalaoro)

## 0.9.0

### Minor Changes

- d0a46b8: Use `arc sync --no-update` to skip skill update checks and `--no-ci` to skip sync in CI.
  Sync now skips unnecessary installation work and preserves unchanged lockfiles.

  Run `arc guide` to list built-in references and `arc guide setup` for project setup instructions.

### Patch Changes

- 4a50fa4: Arc now removes temporary configuration files when a write fails and stops oversized
  skill downloads as soon as they exceed the 10 MiB limit.
- 2adcdb1: Arc now checks GitHub skills for updates with one shared file listing per repository and
  ref. For project skills, sync can download individual files when line endings make a change hard
  to identify. Arc falls back to Git when it cannot verify the result.
- 4a50fa4: The Windows executables now show the Arc icon in File Explorer.

## 0.8.1

### Patch Changes

- f81f9c9: Check upstream skill content on install and advance changed commit pins on update. Keep
  named updates scoped to the selected skills or MCP packages. Protect managed entries when a
  manifest goes missing, validate imports and install flags before writing, and report usage and
  reset failures in JSON.

## 0.8.0

### Minor Changes

- 5e7bc76: Use `--local` with `--global` to manage skills and MCP servers in
  `~/.agents/agents.local.toml`.
- 4bc0638: Set `AGENTS_SYNC` to `0`, `false`, or `no` to skip `arc sync` in CI or a shared setup
  script. Values are case-insensitive.

### Patch Changes

- d54a6e9: When `arc skills add` finds a selected skill in the manifest, choose which existing
  entries to replace. New skills are still added. Use `--yes` to skip existing entries or `--force`
  to replace them without a prompt.
- 2dcbe1c: `arc sync` uses local skills already in a project or global installation directory as the
  source for links and copies. agentsrc keeps the source directory when you sync or remove the
  skill.

## 0.7.0

### Minor Changes

- 62fef9d: Add `arc mcp auth` (alias `login`) to check authentication status and authenticate remote
  MCP servers across supported agents in sequence:

  - Checks per-agent status in parallel and skips servers that are already authenticated,
    unsupported, pending approval, or out of sync with the manifest.
  - Runs native CLI login commands sequentially for Claude Code, Codex, and OpenCode, and shows a
    manual `/mcp` reminder for Antigravity.
  - Supports `--status`, `--dry-run`, `--json` (with `--status` or `--dry-run`), `--force`, and
    `--no-browser`.

- 3ad4102: Install MCP servers from your global manifest into T3 Code with
  `arc mcp install -g -a t3code`.

## 0.6.0

### Minor Changes

- 957e178: agentsrc now needs Node.js 24 or later when installed with npm. Upgrade Node before you
  update agentsrc. The standalone binaries are not affected.

  `arc ui` is removed. Use `-i` on `list`, `update`, and `remove` instead, as described below. To
  import entries that other tools installed, use `arc init` or `install --force`.

  Choose skills and MCP servers from a list. Add `-i` to `list`, `update`, or `remove`:

  - `arc skills update -i` and `arc mcp update -i` update only the entries you check with Space.
  - `arc skills remove -i` and `arc mcp remove -i` remove the entries you check after you confirm.
    Running `remove` with no names in a terminal shows the same list.
  - `arc skills list -i` opens a full-screen list that you filter by typing. Press Enter to see a
    skill's description, source, and path, then `e` to edit it, `o` to show it in your file manager,
    `u` to update it, or `d` to remove it. `arc mcp list -i` works the same way, and `e` opens the
    manifest that declares the server. The list fits narrow terminals.

## 0.5.0

### Minor Changes

- 26e6abf: agentsrc now supports three more agents: Antigravity (`antigravity`), Pi (`pi`), and
  oh-my-pi (`oh-my-pi`). Add their IDs to `agents`, or let agentsrc detect them, and your skills and
  MCP servers are installed for them like any other agent. One `antigravity` entry covers the
  Antigravity app, IDE, and CLI.

  `arc usage` shows your Antigravity and oh-my-pi limits. Run `arc usage agy` or `arc usage omp` to
  check one of them. A limit without a known reset time now shows only what is left, instead of
  "Reset unknown".

## 0.4.0

### Minor Changes

- aabbcdc: Guide users through `arc mcp add` when server details are missing in a terminal. Show
  separate examples for npm packages, remote URLs, and local commands in `arc mcp add --help`.
- 8ffc7d4: Add a local manifest, `.agents/agents.local.toml`, for skills and MCP servers that stay
  private to one checkout. Use `--local` (`-l`) with `add`, `update`, `remove`, and
  `install <source>`. `arc sync`, `list`, and `install` without a source cover both manifests.
  agentsrc keeps local files out of Git through `.git/info/exclude`.

  `arc skills add -l` now means `--local`. Use `--list` to list the skills in a source.

- 3339fde: Redesign the command output. `init`, `sync`, and the skill and MCP change commands now
  show their steps in a frame, group the results in one box per kind of change, and end with next
  steps. `skills list` and `mcp list` show each item with labelled fields, and agents appear by
  name, such as Claude Code. Output stays readable in narrow terminals.

  `arc usage` shows one box per agent, and `arc usage reset` keeps your answers and the request ID
  in the frame. Resets have readable names, such as "5h reset". The `--json` output is unchanged.

## 0.3.0

### Minor Changes

- 5e0ee29: Add `arc ui`, a keyboard-driven full-screen manager for project and global skills and MCP
  servers. Select entries across tabs, review combined plans, and apply batch updates, repairs,
  imports, and removals. Add skills from discovered sources and configure MCP servers through forms.

  Require Node.js 22 or later for npm installations.

## 0.2.0

### Minor Changes

- 0dcc74d: Add `arc usage` with account identity, subscription limits, and reset timing for Codex,
  Claude, and OpenCode Go. Support banked reset credits and claims for Codex and Claude.

## 0.1.0

### Minor Changes

- f4cd6f9: Add the `arc` CLI and npm alias `agentsrc`, with interactive project and global
  initialization and selective imports from existing harnesses. Add source development commands and
  standalone platform binaries to automated releases.

### Patch Changes

- 43a42cb: Provide `agents` and `agentsrc` aliases alongside `arc` in standalone archives and mise
  installations.
- 6f3c409: Reduce standalone executable size with ahead-of-time compilation and runtime trimming.
  Build and test release executables on native runners for all supported platforms.

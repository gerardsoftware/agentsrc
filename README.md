# agentsrc

Keep your agent skills and MCP servers in one configuration file.

## Supported Agents

| Agent       | Skills | MCP Servers | Usage |
| ----------- | ------ | ----------- | ----- |
| Claude Code | ✅     | ✅          | ✅    |
| Codex       | ✅     | ✅          | ✅    |
| OpenCode v2 | ✅     | ✅          | ✅    |
| Antigravity | ✅     | ✅          | ✅    |
| Pi          | ✅     | ✅          | ❌    |
| oh-my-pi    | ✅     | ✅          | ✅    |
| T3 Code     | ❌     | Global only | ❌    |

## Installation

### For Agents

Paste this into your coding agent.

```md
Set up `agentsrc` for this project. Install it with npm as a dev dependency. Run
`npx agentsrc guide setup` and follow the instructions.
```

### Manual Installation

Install with npm (Node 24 or later):

```bash
npm install -g agentsrc
```

Or install a standalone binary with [mise](https://mise.jdx.dev):

```bash
mise use -g github:gerardsoftware/agentsrc
```

Both provide the `arc` command.

## Quick Start

Run these commands from your project directory and follow the prompts:

```bash
arc init
arc skills add vercel-labs/agent-skills
arc mcp add npm:@upstash/context7-mcp
```

The selected skills and Context7 MCP server are now installed for your coding agents.

## Configuration

The configuration file lives in `.agents/agents.toml`, and typically looks like:

```toml
agents = ["claude-code", "codex", "opencode"]

[skills]
web-design-guidelines = "vercel-labs/agent-skills"

[mcp.context7]
package = "npm:@upstash/context7-mcp"
```

Use `--local` for private settings in this checkout or `-g` for settings across projects. See
[Configuration](docs/configuration.md) for agent selection and shared manifests.

## Common Commands

| Task   | Skills                         | MCP Servers                              |
| ------ | ------------------------------ | ---------------------------------------- |
| Add    | `arc skills add <source>`      | [`arc mcp add`](docs/mcp.md#add-servers) |
| List   | `arc skills list`              | `arc mcp list`                           |
| Update | `arc skills update [names...]` | `arc mcp update [names...]`              |
| Remove | `arc skills remove <names...>` | `arc mcp remove <names...>`              |

Add `-i` to `list`, `update`, or `remove` to select entries interactively. Run `arc usage` to check
your subscription limits.

## Documentation

Run `arc guide` for the built-in guide or `arc <command> --help` for command options.

- [Setup](docs/setup.md) — Initialize a project and configure Git hooks.
- [Skills](docs/skills.md) — Install, update, and share skills.
- [MCP servers](docs/mcp.md) — Connect servers and manage authentication.
- [Configuration](docs/configuration.md) — Choose agents and manage shared and private settings.
- [CI](docs/ci.md) — Verify a checkout or install on a fresh runner.
- [Usage](docs/usage.md) — Check allowances and claim banked resets.
- [Contributing](CONTRIBUTING.md) — Develop and release agentsrc.

## License

[AGPL-3.0](LICENSE).

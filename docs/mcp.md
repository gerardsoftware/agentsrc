# MCP Servers

Use `arc mcp` to connect your coding agents to tools and services. By default, changes apply to the
current project. Add `-g` for all projects or `--local` for a private entry in this checkout.

## Add Servers

Run `arc mcp add` for prompts, or choose a command below. Arc saves the server in
`.agents/agents.toml` and configures the selected agents.

| Server        | Command                                                       |
| ------------- | ------------------------------------------------------------- |
| npm package   | `arc mcp add npm:@upstash/context7-mcp`                       |
| Remote URL    | `arc mcp add https://mcp.linear.app/mcp --name linear`        |
| Local command | `arc mcp add local-tools -- node /absolute/path/to/server.js` |

- **npm package.** Make sure your agent can run `npx`. To restrict updates, supply a version range
  such as `'npm:@upstash/context7-mcp@^1'`.
- **Remote URL.** Use `--transport sse` if the server requires SSE. HTTP is the default. Repeat
  `--header KEY=VALUE` to set multiple headers.
- **Local command.** Put the server name and Arc options before `--`. Put the executable and its
  arguments after it. For prompts, run `arc mcp add local-tools --` and enter arguments as a JSON
  array, such as `["./server.js", "--port", "3000"]`.

Arc derives server names from package names and hostnames. Use `--name` to choose your own. In
scripts, CI, or with `--yes`, supply all required details. Check the result with `arc mcp list`.

## Authenticate Remote Servers

For OAuth servers, run `arc mcp auth` after installation. Claude Code, Codex, and OpenCode support
CLI login. For Antigravity, sign in through `/mcp` in `agy` or the Antigravity app.

| Task                                                      | Command                                    |
| --------------------------------------------------------- | ------------------------------------------ |
| Sign in to servers without an `Authorization` header      | `arc mcp auth`                             |
| Sign in to one server                                     | `arc mcp auth linear`                      |
| Sign in again using a printed URL on Claude Code or Codex | `arc mcp auth linear --force --no-browser` |
| Check status without starting login                       | `arc mcp auth --status --json`             |

Arc skips authenticated agents unless you use `--force`. Use `--json` with `--status` or
`--dry-run`.

## Environment Variables

Set credentials in the environment your agent uses. Reference them with `${VAR}` in the manifest.
Arc keeps the reference in generated configuration. In a shell, single-quote the value to avoid
inserting the secret.

```bash
arc mcp add npm:@upstash/context7-mcp --env 'CONTEXT7_API_KEY=${CONTEXT7_API_KEY}'
```

Repeat `--env KEY=VALUE` for additional variables on npm packages or local commands. For remote
servers, use `--header`. Run `arc mcp list` to check agent compatibility. Use `$${VAR}` for literal
`${VAR}` text where supported.

## Import Existing Servers

If the project already has a manifest, use `arc mcp add` or edit the manifest and run
`arc mcp install`. Otherwise, inspect existing servers and select the ones to import.

```bash
arc init --list
arc init --mcp codex:db
arc mcp install --force --dry-run
```

Use an agent prefix such as `codex:db` to distinguish duplicate names. Use `--mcp '*'` to import all
candidates. With `--yes`, specify imports explicitly. To import global servers, use `-g` on each
command.

`arc init` leaves existing agent files untouched. Review the preview before running
`arc mcp install --force`. **Force can replace existing servers with matching names.** Rename a
server to keep both. Imported credentials remain literal, so replace secrets before committing.

## Manage Servers

Run `arc mcp install` to restore declared servers. Use `arc mcp update` to update npm packages
within their version ranges.

Use `arc mcp list -i` to browse, update, or remove servers. In scripts, pass names directly to
`arc mcp update` or `arc mcp remove`. Removing an inherited server disables it in your manifest.

## Configuration

Each entry in `.agents/agents.toml` needs exactly one of `package`, `command`, or `url`. After
editing, run `arc mcp install`.

### npm Packages

```toml
[mcp.context7]
package = "npm:@upstash/context7-mcp"
version = "^1"
env = { CONTEXT7_API_KEY = "${CONTEXT7_API_KEY}" }
```

Include the `npm:` prefix. Without a version range, Arc selects the latest version on first install.
The lockfile keeps that version until you update it. Use `args` for additional arguments.

### Local Commands

```toml
[mcp.local-tools]
command = "node"
args = ["/absolute/path/to/server.js"]
env = { LOG_LEVEL = "info" }
```

Use an executable on `PATH` or an absolute path. Relative arguments depend on the agent's working
directory. Use absolute paths when agents start in different directories.

### Remote Servers

```toml
[mcp.linear]
url = "https://mcp.linear.app/mcp"
transport = "http"
headers = { Authorization = "Bearer ${LINEAR_TOKEN}" }
```

For OAuth login, omit the `Authorization` header. Remote servers accept `http` or `sse` and do not
accept `env`, `args`, or `version`.

## Agent Compatibility

Arc rejects unsupported settings before writing MCP configuration. Check `arc mcp list` for the
reason. Limit a server to compatible agents with an entry such as `agents = ["codex"]` in its server
table.

T3 Code requires global configuration. Use `-g -a t3code` or select it in the global manifest.

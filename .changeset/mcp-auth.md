---
"agentsrc": minor
---

Add `arc mcp auth` (alias `login`) to check authentication status and authenticate remote MCP
servers across supported agents in sequence:

- Checks per-agent status in parallel and skips servers that are already authenticated, unsupported,
  pending approval, or out of sync with the manifest.
- Runs native CLI login commands sequentially for Claude Code, Codex, and OpenCode, and shows a
  manual `/mcp` reminder for Antigravity.
- Supports `--status`, `--dry-run`, `--json` (with `--status` or `--dry-run`), `--force`, and
  `--no-browser`.

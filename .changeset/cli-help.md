---
"agentsrc": patch
---

## CLI

### Command help and argument parsing

Arc now suggests corrections for misspelled flags and shows aliases and repeatable options in
command help. Existing `--no-` flags still work even when help lists only the positive form.

Arc reports unexpected arguments after `--` instead of silently ignoring them. `mcp add` and
`mcp install` still forward local commands and their arguments after `--`.

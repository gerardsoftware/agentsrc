# Usage

Run `arc usage` to see how much of each subscription remains and when each limit resets. Arc uses
your existing logins and needs no project configuration.

## Check Usage

```bash
arc usage
arc usage codex
arc usage claude-code --json
```

Each report shows the account when available, remaining allowance, and time until the next automatic
reset. Providers usually report percentages and include usage outside agentsrc.

Some providers omit reset times for unused limits. If an account is missing, check its CLI login.

## Claim a Banked Reset

Codex and Claude Code let you spend a banked credit before the next automatic reset. **A claim
spends an existing credit immediately.** Arc never buys credits.

Check the credit count and next expiry with `arc usage`. For credit IDs, reset types, and individual
expiries, use `arc usage --json`. It distinguishes credits that never expire from those with unknown
expiry. If Arc cannot retrieve credits, it still shows available usage and marks missing details as
unknown.

Run `arc usage reset` to choose a signed-in agent and a credit. To skip the agent picker, name the
agent. To skip the credit picker too, add `--next`.

```bash
arc usage reset
arc usage reset claude-code
arc usage reset codex --next
```

Arc checks available credits and lists the earliest expiry first. Credits without a reported expiry
come last. `--next` selects the first credit. Cancelling either picker or declining confirmation
spends nothing.

### Check What the Credit Covers

A credit can restore one exhausted limit even if another covered limit is full. A session reset
leaves an exhausted weekly limit in place. Claude Fable credits restore only Fable’s share of weekly
usage. You cannot claim expired or paused Claude grants.

Check the coverage and expiry before confirming. An uncovered limit may still block usage.

Each claim needs confirmation unless you pass `--yes`. Warnings still appear with `--yes`. For
scripts, specify the agent and pass `--next --yes`.

```bash
arc usage reset codex --next --yes
```

The provider determines whether the claim succeeds. Run `arc usage` again to check your limits.

### Retry an Unconfirmed Claim

Arc prints a request ID to stderr before submitting a claim. It never retries automatically. Use
`--credit` to select a specific credit. If the outcome is uncertain, **reuse the original request
ID** with the same account, agent, and credit ID. For Codex, set `CREDIT_ID` and `REQUEST_ID` to the
original values before retrying.

```bash
arc usage reset codex --credit "$CREDIT_ID" --request-id "$REQUEST_ID"
```

A retry submits the original claim even if the credit has disappeared from the available list. It
still requires confirmation unless you pass `--yes`.

## Connect Your Account

Sign in through the agent’s CLI. If your login expires, sign in again. Arc does not refresh or
rewrite credentials. It sends credentials only to the corresponding provider over HTTPS. Arc
supports API-key billing only for OpenCode Go.

- **Codex** requires a ChatGPT login. If you use a custom configuration directory, check
  `CODEX_HOME`.
- **Claude Code** uses your CLI login. Check `CLAUDE_CONFIG_DIR` if Arc cannot find it. On macOS,
  use the default Keychain service. Reset claims require a saved Claude Code organization.
- **OpenCode Go** requires OpenCode v2 with `opencode auth export` available on `PATH`. Arc uses the
  active Go credential or falls back to your OpenCode Console login. For an API key, the report
  identifies the selected key. Zen balances and other connected providers are excluded.
- **Antigravity** requires a signed-in CLI with `agy usage --json`. The report omits your account
  name.
- **oh-my-pi** requires `omp usage --json`. To claim a reset, run `omp usage reset` directly.

## Use JSON in Scripts

Pass `--json` to write one JSON object to stdout. Diagnostics go to stderr. On an unconfirmed reset,
save the credit and request IDs for a retry.

| Exit Code | Meaning                                                                                 |
| --------- | --------------------------------------------------------------------------------------- |
| `0`       | Successful lookup or claim. Reaching a usage limit still counts as a successful lookup. |
| `1`       | A lookup or claim failed. Partial failures preserve successful provider reports.        |
| `2`       | Invalid arguments.                                                                      |

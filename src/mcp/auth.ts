import { ReportedError, UsageError } from "#errors.ts";
import { HarnessNames } from "#harness/ids.ts";
import type { HarnessId } from "#harness/ids.ts";
import type { McpAuth, McpAuthState, McpAuthStatus } from "#harness/mcp-auth.ts";
import { selectAdapters } from "#harness/registry.ts";
import type { Adapter } from "#harness/registry.ts";
import type { McpEntry } from "#manifest/schema.ts";
import type { Scope } from "#scope.ts";
import { Ui } from "#ui.ts";
import { isTable } from "#util/config-value.ts";
import type { ConfigTable, ConfigValue } from "#util/config-value.ts";
import type { Workspace } from "#workspace.ts";

export type HarnessAuthState = McpAuthState | "not-installed" | "manual";

export interface HarnessAuthEntry {
  harness: HarnessId;
  state: HarnessAuthState;
  detail?: string;
  hint?: string;
  /** True when the harness requires a confirmed endpoint URL and `status()` matched it. */
  verifiedUrl?: boolean;
}

export interface ServerAuthReport {
  name: string;
  url: string;
  local: boolean;
  harnesses: Array<HarnessAuthEntry>;
}

export interface AuthServersOptions {
  force: boolean;
  noBrowser: boolean;
  statusOnly: boolean;
  json: boolean;
  dryRun: boolean;
}

interface TargetServer {
  name: string;
  url: string;
  entry: McpEntry;
  workspace: Workspace;
  adapters: Array<Adapter>;
}

interface LoginStep {
  server: TargetServer;
  adapter: Adapter;
  auth: McpAuth;
}

const StateDescriptions = {
  authenticated: { color: "green", icon: "✓", label: "Authenticated" },
  "needs-auth": { color: "yellow", icon: "!", label: "Needs authentication" },
  "pending-approval": { color: "yellow", icon: "⏸", label: "Pending approval" },
  manual: { color: "blue", icon: "○", label: "Manual auth required" },
  "not-installed": { color: "gray", icon: "—", label: "Not installed" },
  unsupported: { color: "gray", icon: "—", label: "Unsupported" },
  error: { color: "red", icon: "✗", label: "Error" },
  unknown: { color: "yellow", icon: "?", label: "Unknown" },
} as const satisfies Record<
  HarnessAuthState,
  { color: "green" | "yellow" | "blue" | "gray" | "red"; icon: string; label: string }
>;

/** Checks MCP authentication status across harnesses and walks through supported logins sequentially. */
export async function authServers(
  shared: Workspace,
  local: Workspace | undefined,
  names: Array<string>,
  options: AuthServersOptions
) {
  if (options.json && !options.statusOnly && !options.dryRun) {
    throw new UsageError("`--json` can only be used with `--status` or `--dry-run`.");
  }

  const allEntries = collectManifestEntries(shared, local);
  assertKnownServers(allEntries, names);

  const selected =
    names.length > 0 ? allEntries.filter((item) => names.includes(item.name)) : allEntries;

  const eligible = selected.filter((item) => isEligibleForAuth(item.entry, names.length > 0));

  if (eligible.length === 0) {
    const message =
      names.length > 0
        ? "Only remote MCP servers support authentication."
        : "No remote MCP servers need authentication.";

    if (options.json) {
      const payload: ConfigTable = { dryRun: options.dryRun, servers: [] };

      if (options.dryRun) {
        payload.planned = [];
      }

      Ui.json(payload);

      return;
    }

    Ui.info(message);

    return;
  }

  const targets: Array<TargetServer> = eligible.map((item) => ({
    name: item.name,
    url: "url" in item.entry ? item.entry.url : "",
    entry: item.entry,
    workspace: item.workspace,
    adapters: selectAdapters({
      entry: item.entry.agents,
      flag: item.workspace.flags.agents,
      manifest: item.workspace.manifest.agents,
    }),
  }));

  const reports = await inspectAuthStatus(targets, options.json);
  const steps = collectLoginSteps(targets, reports, options.force);

  if (options.json) {
    const payload: ConfigTable = {
      dryRun: options.dryRun,
      servers: reports.map((report) => serializeReport(report)),
    };

    if (options.dryRun) {
      payload.planned = steps.map((step) => ({
        harness: step.adapter.id,
        server: step.server.name,
      }));
    }

    Ui.json(payload);

    return;
  }

  renderStatusReports(reports);

  if (options.statusOnly) {
    emitFollowUpHints(reports);

    return;
  }

  if (options.dryRun) {
    renderDryRunPlan(steps, reports);
    emitFollowUpHints(reports);

    return;
  }

  if (steps.length === 0) {
    Ui.step(describeNoLogins(reports));
    emitFollowUpHints(reports);

    return;
  }

  const failures = await runLoginWalkthrough(steps, options.noBrowser);
  emitFollowUpHints(reports);

  if (failures.length > 0) {
    throw new ReportedError(
      `${failures.length} MCP authentication ${failures.length === 1 ? "step" : "steps"} failed.`
    );
  }
}

interface ManifestItem {
  name: string;
  entry: McpEntry;
  workspace: Workspace;
}

function collectManifestEntries(
  shared: Workspace,
  local: Workspace | undefined
): Array<ManifestItem> {
  const items: Array<ManifestItem> = [];

  for (const [name, declared] of Object.entries(shared.manifest.mcp)) {
    items.push({ name, entry: declared.entry, workspace: shared });
  }

  if (local) {
    for (const [name, declared] of Object.entries(local.manifest.mcp)) {
      items.push({ name, entry: declared.entry, workspace: local });
    }
  }

  return items;
}

function assertKnownServers(items: Array<ManifestItem>, names: Array<string>) {
  if (names.length === 0) {
    return;
  }

  const known = new Set(items.map((item) => item.name));
  const unknown = names.filter((name) => !known.has(name));

  if (unknown.length > 0) {
    const label = unknown.length === 1 ? "MCP server" : "MCP servers";
    throw new UsageError(`Unknown ${label}: ${unknown.join(", ")}.`);
  }
}

function isEligibleForAuth(entry: McpEntry, explicitlyNamed: boolean) {
  if (!("url" in entry)) {
    return false;
  }

  if (explicitlyNamed) {
    return true;
  }

  return !hasAuthorizationHeader(entry.headers);
}

function hasAuthorizationHeader(headers: Record<string, string> | undefined) {
  if (!headers) {
    return false;
  }

  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

async function inspectAuthStatus(
  targets: Array<TargetServer>,
  quiet: boolean
): Promise<Array<ServerAuthReport>> {
  const spin = quiet ? undefined : Ui.spinner();
  spin?.start("Checking MCP authentication status...");

  try {
    const installedStateByPair = new Map<string, "match" | "missing" | "outdated">();
    const statusQueries = new Map<string, { auth: McpAuth; scope: Scope; names: Set<string> }>();

    await Promise.all(
      targets.flatMap((target) =>
        target.adapters.map(async (adapter) => {
          const found = await adapter.mcp.find(target.workspace.scope, target.name);
          const installState = classifyInstalled(found?.config, target.url);
          installedStateByPair.set(pairKey(target, adapter), installState);

          const { auth } = adapter.mcp;

          if (installState !== "match" || !auth) {
            return;
          }

          const queryKey = `${adapter.id}:${scopeKey(target.workspace.scope)}`;
          const existing = statusQueries.get(queryKey);

          if (existing) {
            existing.names.add(target.name);
          } else {
            statusQueries.set(queryKey, {
              auth,
              scope: target.workspace.scope,
              names: new Set([target.name]),
            });
          }
        })
      )
    );

    const statusByQuery = new Map<string, Record<string, McpAuthStatus>>();

    await Promise.all(
      [...statusQueries.entries()].map(async ([queryKey, query]) => {
        const result = await query.auth.status(query.scope, [...query.names]);
        statusByQuery.set(queryKey, result);
      })
    );

    spin?.stop("Checked MCP authentication status");

    return targets.map((target) => ({
      name: target.name,
      url: target.url,
      local: Boolean(target.workspace.scope.local),
      harnesses: target.adapters.map((adapter): HarnessAuthEntry => {
        const installState = installedStateByPair.get(pairKey(target, adapter)) ?? "missing";

        if (installState === "missing") {
          return {
            harness: adapter.id,
            state: "not-installed",
            hint: "Run `arc mcp install` first.",
          };
        }

        if (installState === "outdated") {
          return {
            harness: adapter.id,
            state: "not-installed",
            detail: "Installed URL differs from manifest",
            hint: "Run `arc mcp install` to update the server before authenticating.",
          };
        }

        if (!adapter.mcp.auth) {
          if (adapter.mcp.manualAuthHint) {
            return {
              harness: adapter.id,
              state: "manual",
              hint: adapter.mcp.manualAuthHint,
            };
          }

          return {
            harness: adapter.id,
            state: "unsupported",
            detail: "No CLI login command",
          };
        }

        const queryKey = `${adapter.id}:${scopeKey(target.workspace.scope)}`;
        const status = statusByQuery.get(queryKey)?.[target.name];

        if (!status) {
          if (adapter.mcp.auth.requiresVerifiedUrl) {
            return {
              harness: adapter.id,
              state: "not-installed",
              detail: `Not active in ${HarnessNames[adapter.id]} CLI`,
              hint: `Ensure this project is trusted in ${HarnessNames[adapter.id]} and run \`arc mcp install\`.`,
            };
          }

          return { harness: adapter.id, state: "unknown" };
        }

        if (status.url !== undefined && status.url !== target.url) {
          return {
            harness: adapter.id,
            state: "not-installed",
            detail: "Active CLI server URL differs from manifest",
            hint: `Ensure this project is trusted in ${HarnessNames[adapter.id]} and run \`arc mcp install\`.`,
          };
        }

        const entry: HarnessAuthEntry = {
          harness: adapter.id,
          state: status.state,
        };

        if (status.url === target.url) {
          entry.verifiedUrl = true;
        }

        if (status.detail) {
          entry.detail = status.detail;
        }

        if (status.state === "pending-approval") {
          entry.hint = "Open Claude Code and approve this project's `.mcp.json` server.";
        }

        return entry;
      }),
    }));
  } catch (error) {
    spin?.stop("Failed to check MCP authentication status");

    throw error;
  }
}

function collectLoginSteps(
  targets: Array<TargetServer>,
  reports: Array<ServerAuthReport>,
  force: boolean
): Array<LoginStep> {
  const steps: Array<LoginStep> = [];

  for (const [index, target] of targets.entries()) {
    const report = reports[index];

    if (!report) {
      continue;
    }

    for (const adapter of target.adapters) {
      const { auth } = adapter.mcp;

      if (!auth) {
        continue;
      }

      const entry = report.harnesses.find((item) => item.harness === adapter.id);

      if (
        !entry ||
        entry.state === "not-installed" ||
        entry.state === "pending-approval" ||
        entry.state === "unsupported" ||
        (auth.requiresVerifiedUrl && !entry.verifiedUrl)
      ) {
        continue;
      }

      if (force || entry.state !== "authenticated") {
        steps.push({ server: target, adapter, auth });
      }
    }
  }

  return steps;
}

async function runLoginWalkthrough(steps: Array<LoginStep>, noBrowser: boolean) {
  const failures: Array<string> = [];
  const warnedNoBrowser = new Set<HarnessId>();

  for (const [index, step] of steps.entries()) {
    const harnessName = HarnessNames[step.adapter.id];
    const progress = `(${index + 1}/${steps.length})`;

    Ui.step(`Authenticating ${step.server.name} on ${harnessName} ${progress}`);

    if (
      noBrowser &&
      step.auth.supportsNoBrowser === false &&
      !warnedNoBrowser.has(step.adapter.id)
    ) {
      warnedNoBrowser.add(step.adapter.id);
      Ui.warn(`${harnessName} does not support \`--no-browser\`; running its default login flow.`);
    }

    try {
      // Login steps must run sequentially so browser tabs and localhost callbacks do not collide.
      // oxlint-disable-next-line no-await-in-loop
      await step.auth.login(step.server.workspace.scope, step.server.name, { noBrowser });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(`${step.server.name} on ${harnessName}: ${reason}`);
      Ui.failure(`${step.server.name} on ${harnessName}: ${reason}`);
    }
  }

  return failures;
}

function serializeReport(report: ServerAuthReport): ConfigTable {
  const harnesses = report.harnesses.map((entry): ConfigTable => {
    const row: ConfigTable = {
      harness: entry.harness,
      state: entry.state,
    };

    if (entry.detail) {
      row.detail = entry.detail;
    }

    if (entry.hint) {
      row.hint = entry.hint;
    }

    return row;
  });

  const serialized: ConfigTable = {
    name: report.name,
    url: report.url,
    harnesses,
  };

  if (report.local) {
    serialized.local = true;
  }

  return serialized;
}

function renderStatusReports(reports: Array<ServerAuthReport>) {
  for (const report of reports) {
    const title = report.local ? `${report.name} (local)` : report.name;

    const lines =
      report.harnesses.length === 0
        ? [Ui.style("dim", "No target harnesses selected.", true, process.stderr)]
        : report.harnesses.map((entry) => formatHarnessLine(entry));

    Ui.box(title, lines);
  }
}

function formatHarnessLine(entry: HarnessAuthEntry) {
  const name = HarnessNames[entry.harness];
  const { icon, label, color } = StateDescriptions[entry.state];
  const badge = Ui.style(color, `${icon} ${label}`, true, process.stderr);
  const detail = entry.detail ? Ui.style("dim", ` (${entry.detail})`, true, process.stderr) : "";

  return `${name.padEnd(14)} ${badge}${detail}`;
}

function renderDryRunPlan(steps: Array<LoginStep>, reports: Array<ServerAuthReport>) {
  if (steps.length === 0) {
    Ui.step(`Dry run · ${describeNoLogins(reports)}`);

    return;
  }

  const lines = steps.map(
    (step) => `Would authenticate ${step.server.name} on ${HarnessNames[step.adapter.id]}`
  );

  Ui.box("Planned Logins (dry run)", lines);
}

function describeNoLogins(reports: Array<ServerAuthReport>) {
  const entries = reports.flatMap((report) => report.harnesses);
  const hasAuthenticated = entries.some((entry) => entry.state === "authenticated");

  const hasNonAuthenticatedActionable = entries.some(
    (entry) =>
      entry.state !== "authenticated" && entry.state !== "manual" && entry.state !== "unsupported"
  );

  return hasAuthenticated && !hasNonAuthenticatedActionable
    ? "All supported MCP servers are already authenticated."
    : "No CLI logins are scheduled.";
}

function classifyInstalled(
  config: ConfigValue | undefined,
  expectedUrl: string
): "match" | "missing" | "outdated" {
  if (config === undefined) {
    return "missing";
  }

  if (!isTable(config)) {
    return "outdated";
  }

  return config.url === expectedUrl || config.serverUrl === expectedUrl ? "match" : "outdated";
}

function emitFollowUpHints(reports: Array<ServerAuthReport>) {
  const seen = new Set<string>();

  for (const report of reports) {
    for (const entry of report.harnesses) {
      if (!entry.hint) {
        continue;
      }

      const key = `${entry.harness}:${entry.state}`;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      Ui.hint(`${HarnessNames[entry.harness]}: ${entry.hint}`);
    }
  }
}

function pairKey(target: TargetServer, adapter: Adapter) {
  return `${target.name}:${scopeKey(target.workspace.scope)}:${adapter.id}`;
}

function scopeKey(scope: Scope) {
  return `${scope.kind}:${scope.root}:${scope.local ? "local" : "shared"}`;
}

import { OperationError, UsageError } from "#errors.ts";
import { describeHarnesses, HarnessNames } from "#harness/ids.ts";
import type { Adapter } from "#harness/registry.ts";
import { displayPath, displaySource } from "#ledger.ts";
import type { Change } from "#ledger.ts";
import { assertExcludable, excludeLocalPaths } from "#local/git.ts";
import {
  commitManifestChange,
  prepareManifestEntries,
  disableManifestEntry,
  removeManifestEntry,
} from "#manifest/edit.ts";
import type { ManifestChange } from "#manifest/edit.ts";
import { applyActions } from "#mcp/apply.ts";
import { parseEnvValue, hasReference } from "#mcp/env.ts";
import { planServers, simulatePlan } from "#mcp/plan.ts";
import type { Action, Plan, PlanOptions, ServerRow } from "#mcp/plan.ts";
import type { NamedEntry } from "#mcp/spec.ts";
import { agentsLockPath, skillsLockPath } from "#scope.ts";
import { Ui } from "#ui.ts";
import type { ListItem } from "#ui.ts";
import type { ConfigTable } from "#util/config-value.ts";
import {
  assertOwnNames,
  describePeerName,
  reloadWorkspace,
  saveLock,
  withLocalState,
} from "#workspace.ts";
import type { Workspace } from "#workspace.ts";

/** Makes every harness config match the manifest. */
export async function installServers(workspace: Workspace, options: { force: boolean }) {
  await withLocalState(workspace, async () => {
    await install(workspace, { force: options.force, resolve: true, update: "none" });
  });
}

/** Adds a server to the scope's own manifest, then installs it. */
export async function addServer(
  workspace: Workspace,
  { name, entry }: NamedEntry,
  options: { force: boolean }
) {
  warnAboutSecrets(name, ("url" in entry ? entry.headers : entry.env) ?? {});
  // The manifest is read, planned, written and installed while no other run changes the layer.
  await withLocalState(workspace, async () => {
    await addToManifest(workspace, { name, entry }, options);
  });
}

async function addToManifest(
  workspace: Workspace,
  { name, entry }: NamedEntry,
  options: { force: boolean }
) {
  const { agents } = workspace.flags;
  const recorded = agents ? { ...entry, agents } : entry;

  const change = await prepareManifestEntries(
    workspace.manifestFile,
    "mcp",
    [{ name, entry: recorded }],
    options
  );

  const candidate = {
    ...workspace,
    manifest: {
      ...workspace.manifest,
      mcp: {
        ...workspace.manifest.mcp,
        [name]: {
          declaredIn: { kind: "file", path: workspace.manifestFile } as const,
          entry: recorded,
        },
      },
    },
  };

  await install(candidate, { force: options.force, resolve: true, update: "none" }, change);
}

/** Moves package entries to the newest version their range allows. Never edits the manifest. */
export async function updateServers(workspace: Workspace, names: string[]) {
  await withLocalState(workspace, async () => {
    await runUpdate(workspace, names);
  });
}

async function runUpdate(workspace: Workspace, names: string[]) {
  const unknown = names.filter((name) => !(name in workspace.manifest.mcp));

  if (unknown.length > 0) {
    throw unknownServers(workspace, unknown);
  }

  const update = names.length > 0 ? names : "all";
  await install(workspace, { force: false, resolve: true, update });

  const unversioned = names.filter((name) => {
    const entry = workspace.manifest.mcp[name]?.entry;

    return entry !== undefined && !("package" in entry);
  });

  if (unversioned.length > 0 && unversioned.length === names.length) {
    Ui.noChanges("Only MCP servers from a package have versions to update.");
  }
}

/**
 * Prints each server with its status. The local layer adds its own servers, marked as local; the
 * shared listing already reports untracked servers.
 */
export async function listServers(
  shared: Workspace,
  local: Workspace | undefined,
  options: { json: boolean }
) {
  const rows = await getListedRows(shared, local);

  if (options.json) {
    Ui.json(rows.map(({ row, isLocal }) => toJsonRow(row, isLocal)));

    return;
  }

  const scope = shared.scope.kind === "global" ? "global" : "project";

  if (rows.length === 0) {
    Ui.info(`No ${scope} MCP servers yet.`);
    Ui.info(`Add one with ${Ui.code("arc mcp add <package or URL>")}.`);

    return;
  }

  Ui.list(
    scope === "global" ? "Global MCP Servers" : "Project MCP Servers",
    rows.map(({ row, isLocal }) => describeServerRow(row, isLocal, shared))
  );

  const missing = rows.filter(({ row }) => row.status === "missing").length;

  if (missing > 0) {
    const command = `arc mcp install${scope === "global" ? " -g" : ""}`;
    const subject = missing === 1 ? "1 MCP server is" : `${missing} MCP servers are`;
    Ui.info("");
    Ui.info(
      `${subject} missing. Run ${Ui.code(command)} to install ${missing === 1 ? "it" : "them"}.`
    );
  }
}

/** The rows of `mcp list`: the shared layer's, then the local layer's own servers. */
export async function getListedRows(shared: Workspace, local: Workspace | undefined) {
  const sharedRows = await listRows(shared);
  const localRows = local === undefined ? [] : await listRows(local);

  return [
    ...sharedRows.map((row) => ({ row, isLocal: false })),
    ...localRows.filter((row) => row.status !== "untracked").map((row) => ({ row, isLocal: true })),
  ];
}

/** The reason an agent cannot use a server, without the "<harness> cannot express <name>:" lead-in. */
function describeIssue(message: string, name: string) {
  const lead = `cannot express the MCP server ${name}: `;
  const start = message.indexOf(lead);

  return start === -1 ? message : message.slice(start + lead.length);
}

const ServerStatuses = {
  missing: { text: "Missing", tone: "yellow" },
  modified: { text: "Modified", tone: "yellow" },
  unsupported: { text: "Unsupported", tone: "red" },
  untracked: { text: "Untracked", tone: "gray" },
} as const;

/** One list row: the source, then the agents, where it was declared, and what an agent cannot use. */
export function describeServerRow(row: ServerRow, isLocal: boolean, shared: Workspace): ListItem {
  const origin = describeOrigin(row, isLocal, shared);
  const fields: [string, string][] = [];

  if (row.harnesses.length > 0) {
    fields.push(["Agents", describeHarnesses(row.harnesses)]);
  }

  if (origin === "local") {
    fields.push(["Manifest", "Local"]);
  } else if (origin) {
    fields.push(["From", displayPath(origin)]);
  }

  for (const issue of row.issues ?? []) {
    fields.push([HarnessNames[issue.harness], describeIssue(issue.message, row.name)]);
  }

  return {
    fields,
    location: row.source || "-",
    name: row.name,
    status: row.status === "ok" ? undefined : ServerStatuses[row.status],
  };
}

/** A local row is marked `local`; a shared row keeps the fields it always had. */
function toJsonRow(row: ServerRow, isLocal: boolean): ConfigTable {
  const json: ConfigTable = { ...row, declaredIn: row.declaredIn ?? null };

  if (isLocal) {
    json.local = true;
  }

  return json;
}

/** `local` for a local server, the extended manifest for an inherited one, otherwise nothing. */
function describeOrigin(row: ServerRow, isLocal: boolean, shared: Workspace) {
  if (isLocal) {
    return "local";
  }

  return row.declaredIn === shared.manifestFile ? "" : (row.declaredIn ?? "");
}

async function listRows(workspace: Workspace) {
  const plan = await planServers(workspace, {
    force: false,
    resolve: false,
    update: "none",
    reportUnsupported: true,
  });

  return plan.rows;
}

/** Removes servers from the manifest, then from the harness configs and the lock. */
export async function removeServers(workspace: Workspace, names: string[]) {
  await withLocalState(workspace, async () => {
    await runRemove(workspace, names);
  });
}

async function runRemove(workspace: Workspace, names: string[]) {
  const unknown = names.filter((name) => !(name in workspace.manifest.mcp));

  if (unknown.length > 0) {
    throw unknownServers(workspace, unknown);
  }

  const mcp = Object.fromEntries(
    Object.entries(workspace.manifest.mcp).filter(([name]) => !names.includes(name))
  );

  const candidate = { ...workspace, manifest: { ...workspace.manifest, mcp } };

  if (workspace.flags.dryRun) {
    await install(candidate, { force: false, resolve: true, update: "none" }, undefined, {
      workspace,
      names,
    });

    return;
  }

  // Plan before editing the manifest so scope or local-harness refusals leave it intact.
  const preflight = await planServers(candidate, { force: false, resolve: false, update: "none" });

  if (workspace.scope.local) {
    await prepareAdapters(candidate, preflight.actions);
  }

  for (const name of names) {
    // Each edit rewrites the manifest, so the edits must run in order.
    // oxlint-disable-next-line no-await-in-loop
    await removeFromManifest(workspace, name);
  }

  const reloaded = await reloadWorkspace(workspace);
  await install(reloaded, { force: false, resolve: true, update: "none" }, undefined, {
    workspace,
    names,
  });
}

async function removeFromManifest(workspace: Workspace, name: string) {
  const isRemoved = await removeManifestEntry(workspace.manifestFile, "mcp", name);
  const reloaded = await reloadWorkspace(workspace);
  const isInherited = name in reloaded.manifest.mcp;

  // An extended manifest still declares it, so this manifest must turn it off.
  if (!isRemoved || isInherited) {
    await disableManifestEntry(workspace.manifestFile, "mcp", name);
  }
}

async function install(
  workspace: Workspace,
  options: PlanOptions,
  change?: ManifestChange,
  removed?: { workspace: Workspace; names: string[] }
) {
  Ui.trackChanges(workspace.flags.dryRun);
  assertOwnNames(workspace, "mcp");
  const plan = await planServers(workspace, options);
  const canWrite = !workspace.flags.dryRun && !workspace.flags.frozen;
  const isLocalProject = workspace.scope.kind === "project" && workspace.scope.local !== undefined;

  if (isLocalProject && canWrite) {
    await excludeLocalFiles(workspace);
  }

  const declared = Object.keys(workspace.manifest.mcp);
  Ui.describeInventory("mcp", declared);
  const hasDeclared = declared.length > 0;

  // Without a target nothing is installed, but servers of a dropped harness are still removed.
  if (hasDeclared && !plan.hasTargets) {
    Ui.noChanges("No agents are set up to use MCP servers.");
    Ui.warn(
      "No harness is set in `agents` and none was detected, so no MCP server was installed. Set `agents` in the manifest."
    );
  }

  if (plan.clashes.length > 0) {
    throw new OperationError(
      `These MCP servers are already in a harness config and agentsrc did not install them:\n${plan.clashes.map((clash) => `  ${clash}`).join("\n")}\nRename one of them, or use --force to replace them.`
    );
  }

  if (workspace.flags.frozen) {
    failIfOutOfDate(workspace, plan);

    return;
  }

  if (workspace.flags.dryRun) {
    // The local layer's checks only read, so a dry run fails where the real run would.
    if (isLocalProject) {
      await assertExcludable(workspace.scope, getLocalFiles(workspace));
    }

    if (workspace.scope.local) {
      await prepareAdapters(workspace, plan.actions);
    }

    reportServerChanges(removed?.workspace ?? workspace, plan, plan.actions, removed?.names);
    simulatePlan(workspace, plan.actions, plan.locked);

    return;
  }

  await prepareAdapters(workspace, plan.actions);
  const applied: Action[] = [];

  const apply = async () => {
    try {
      await applyActions(workspace.scope, plan.actions, (action) => applied.push(action));
    } catch (error) {
      // A harness that was written before another one failed keeps its server. The lock records
      // it, so a later run removes or replaces it, and no other layer can take it over.
      reportServerChanges(removed?.workspace ?? workspace, plan, applied, removed?.names);
      await saveLock(workspace, { ...workspace.lock, mcp: keepApplied(workspace, plan, applied) });

      throw error;
    }

    reportServerChanges(removed?.workspace ?? workspace, plan, applied, removed?.names);
    await releaseStaleClaims(workspace, plan.staleClaims);
    await saveLock(workspace, { ...workspace.lock, mcp: plan.locked });
  };

  await (change === undefined ? apply() : commitManifestChange(change, apply));
}

/**
 * Removes the servers that the local lock still owns although the local manifest no longer
 * declares them, and changes nothing else. A shared install that runs next may then use their
 * names. Returns the names that the local layer gives up; a dry run only reports them.
 */
export async function pruneServers(workspace: Workspace): Promise<Set<string>> {
  return await withLocalState(workspace, async () => await runPrune(workspace));
}

async function runPrune(workspace: Workspace): Promise<Set<string>> {
  const owned = workspace.lock.mcp;
  const stale = Object.keys(owned).filter((name) => workspace.manifest.mcp[name] === undefined);

  if (stale.length === 0) {
    return new Set();
  }

  if (workspace.flags.frozen) {
    throw new OperationError(
      `The manifest and agents.lock disagree about the MCP servers: ${stale.join(", ")} ${stale.length === 1 ? "is" : "are"} no longer declared.`
    );
  }

  // Only managed entries are planned, and no version is resolved: only the cleanup is used.
  const kept = Object.entries(workspace.manifest.mcp).filter(([name]) => name in owned);

  const candidate: Workspace = {
    ...workspace,
    manifest: { ...workspace.manifest, mcp: Object.fromEntries(kept) },
    peer: undefined,
  };

  const plan = await planServers(candidate, { force: false, resolve: false, update: "none" });
  const staleNames = new Set(stale);

  const actions = plan.actions.filter(
    (action) => action.kind === "remove" && staleNames.has(action.name)
  );

  // A server that a harness outside `--agent` still holds stays owned.
  const released = new Set(stale.filter((name) => plan.locked[name] === undefined));

  const mcp = Object.fromEntries(Object.entries(owned).filter(([name]) => !released.has(name)));

  if (workspace.flags.dryRun) {
    if (workspace.scope.kind === "project") {
      await assertExcludable(workspace.scope, getLocalFiles(workspace));
    }

    await prepareAdapters(workspace, actions);
    reportServerChanges(workspace, plan, actions);
    simulatePlan(workspace, actions, mcp);

    return released;
  }

  if (workspace.scope.kind === "project") {
    await excludeLocalFiles(workspace);
  }

  await prepareAdapters(workspace, actions);
  const applied: Action[] = [];

  try {
    await applyActions(workspace.scope, actions, (action) => applied.push(action));
  } finally {
    reportServerChanges(workspace, plan, applied);
  }

  await releaseStaleClaims(
    workspace,
    plan.staleClaims.filter((claim) => staleNames.has(claim.name))
  );
  await saveLock(workspace, { ...workspace.lock, mcp });

  return released;
}

async function releaseStaleClaims(workspace: Workspace, claims: Plan["staleClaims"]) {
  for (const claim of claims) {
    // oxlint-disable-next-line no-await-in-loop
    await claim.adapter.mcp.release?.(workspace.scope, claim.name);
  }
}

/**
 * Checks the prerequisites of every harness that the actions write, before any of them runs. Each
 * adapter hears the names of the servers it adds.
 */
async function prepareAdapters(workspace: Workspace, actions: Action[]) {
  const names = new Map<Adapter, string[]>();

  for (const action of actions) {
    // A local removal also writes a harness config, which must be checked first as well.
    if (action.kind === "add" || workspace.scope.local) {
      const added = action.kind === "add" ? [action.server.name] : [];
      names.set(action.adapter, [...(names.get(action.adapter) ?? []), ...added]);
    }
  }

  await Promise.all(
    [...names].map(([adapter, written]) => adapter.mcp.prepare?.(workspace.scope, written))
  );
}

/** The lock after a failed apply: the previous entries, and each server that was written. */
function keepApplied(workspace: Workspace, plan: Plan, applied: Action[]) {
  const mcp = { ...workspace.lock.mcp };

  const appliedLegacy = new Set(
    applied.flatMap((action) =>
      action.kind === "add" && action.adapter.mcp.isManaged === undefined
        ? [action.server.name]
        : []
    )
  );

  for (const action of applied) {
    const name = action.kind === "add" ? action.server.name : undefined;
    const pin = name === undefined ? undefined : plan.locked[name];

    if (name !== undefined && pin !== undefined) {
      const previous = workspace.lock.mcp[name];

      const ownedByLegacy =
        appliedLegacy.has(name) || (previous !== undefined && previous.owned !== false);

      mcp[name] = ownedByLegacy ? pin : { ...pin, owned: false };
    }
  }

  return mcp;
}

async function excludeLocalFiles(workspace: Workspace) {
  await excludeLocalPaths(workspace.scope, getLocalFiles(workspace));
}

/** The local manifest and locks, which the local layer keeps out of Git. */
function getLocalFiles(workspace: Workspace) {
  const { scope } = workspace;

  return [workspace.manifestFile, agentsLockPath(scope), skillsLockPath(scope)];
}

/** A frozen run changes nothing. It fails when a normal run would change something. */
function failIfOutOfDate(workspace: Workspace, plan: Plan) {
  const isManaging = Object.keys(plan.locked).length > 0 || plan.actions.length > 0;

  if ((!isManaging || workspace.hasLock) && !plan.isLockStale && plan.actions.length === 0) {
    return;
  }

  reportServerChanges(workspace, plan, plan.actions, [], true);

  if (!workspace.hasLock || plan.isLockStale) {
    Ui.change({
      action: workspace.hasLock ? "update" : "add",
      kind: "lock",
      name: displayPath(agentsLockPath(workspace.scope)),
      planned: true,
    });
  }

  Ui.hint(`Run ${Ui.code("arc sync")} locally, then commit the changes.`);
  throw new OperationError(
    "MCP servers or locks are out of date, and --frozen-lockfile prevents changes."
  );
}

function reportServerChanges(
  workspace: Workspace,
  plan: Plan,
  actions: Action[],
  removed: string[] = [],
  planned = false
) {
  const changes = new Map<string, Change>();

  for (const action of actions) {
    const name = action.kind === "add" ? action.server.name : action.name;
    const change = serverChange(workspace, plan, action, name);
    const key = `${change.action}:${name}`;

    const row = changes.get(key) ?? {
      ...change,
      harnesses: [],
      targets: [],
      planned: planned || undefined,
    };

    row.harnesses?.push(action.adapter.id);
    row.targets?.push(action.adapter.mcp.location(workspace.scope));
    changes.set(key, row);
  }

  for (const name of new Set(removed)) {
    const key = `remove:${name}`;

    if (!changes.has(key)) {
      changes.set(key, {
        action: "remove",
        kind: "mcp",
        name,
        detail: serverSource(workspace, name),
      });
    }
  }

  for (const row of changes.values()) {
    Ui.change(row);
  }
}

function serverChange(workspace: Workspace, plan: Plan, action: Action, name: string): Change {
  const previous = workspace.lock.mcp[name];
  const next = plan.locked[name];
  const before = previous?.version;
  const after = next?.version;
  const verb = serverVerb(action, previous !== undefined, before !== after);
  const row: Change = { action: verb, kind: "mcp", name };
  const detail = serverSource(workspace, name) ?? next?.package ?? previous?.package;

  if (before !== undefined && after !== undefined && before !== after && action.kind === "add") {
    return { ...row, detail, field: "version", from: before, to: after };
  }

  return { ...row, detail };
}

function serverSource(workspace: Workspace, name: string) {
  const entry = workspace.manifest.mcp[name]?.entry;

  if (!entry) {
    return;
  }

  if ("package" in entry) {
    return entry.package;
  }

  return "url" in entry ? displaySource(entry.url) : displayPath(entry.command);
}

function serverVerb(
  action: Action,
  hasPrevious: boolean,
  versionChanged: boolean
): Change["action"] {
  if (action.kind === "remove") {
    return "remove";
  }

  if (!hasPrevious && action.reason !== "modified") {
    return "add";
  }

  if (versionChanged || action.reason === "modified") {
    return "update";
  }

  return action.reason === "forced" ? "reinstall" : "restore";
}

function unknownServers(workspace: Workspace, names: string[]) {
  const hints = names.map((name) => describePeerName(workspace, "mcp", name)).join("");

  return new UsageError(
    `${workspace.manifestFile} declares no MCP server named ${names.join(", ")}.${hints}`
  );
}

/** A literal secret on the command line ends up in the manifest. Suggest a reference. */
function warnAboutSecrets(name: string, values: Record<string, string>) {
  const literal = Object.entries(values).flatMap(([key, value]) =>
    hasReference(parseEnvValue(value, key)) ? [] : [key]
  );

  if (literal.length > 0) {
    Ui.warn(
      `mcp.${name}: ${literal.join(", ")} is written to the manifest as given. For a secret, use a reference such as \${${literal[0]}}.`
    );
  }
}

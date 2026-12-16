import { OperationError } from "#errors.ts";
import type { HarnessId } from "#harness/ids.ts";
import { AllAdapters, selectAdapters } from "#harness/registry.ts";
import type { Adapter, HarnessServer } from "#harness/registry.ts";
import type { LockedServer } from "#lock/agents-lock.ts";
import { describeLocation } from "#manifest/load.ts";
import type { McpEntry } from "#manifest/schema.ts";
import { createServer, getPackageName, hashEntry } from "#mcp/entry.ts";
import type { McpServer } from "#mcp/entry.ts";
import { isVersionInRange, resolveVersion } from "#mcp/npm.ts";
import { agentsLockPath } from "#scope.ts";
import { isSameValue } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import type { Workspace } from "#workspace.ts";

/** One change to one harness config. */
export type Action =
  | { kind: "add"; adapter: Adapter; server: McpServer; reason: "missing" | "modified" | "forced" }
  | { kind: "remove"; adapter: Adapter; name: string };

export type Status = "ok" | "modified" | "missing" | "untracked" | "unsupported";

/** One server, as `list` shows it. */
export interface ServerRow {
  name: string;
  source: string;
  status: Status;
  harnesses: Array<HarnessId>;
  /** The manifest that declares the server. Unset for an untracked server. */
  declaredIn: string | undefined;
  /** Rendering failures reported by list; installation still rejects them. */
  issues?: Array<{ harness: HarnessId; message: string }>;
}

export interface Plan {
  actions: Array<Action>;
  /** Ownership claims for self-managed adapters whose server was already deleted outside agentsrc. */
  staleClaims: Array<{ adapter: Adapter; name: string }>;
  /** What `lock.mcp` must hold after the plan is applied. */
  locked: Record<string, LockedServer>;
  /** True when the lock on disk differs from `locked`. */
  isLockStale: boolean;
  rows: Array<ServerRow>;
  /** False when no harness is set or detected, so there is nowhere to install. */
  hasTargets: boolean;
  /** Servers that a harness already holds and agentsrc did not install. Empty with `force`. */
  clashes: Array<string>;
}

export interface PlanOptions {
  /** Rewrite every entry, and replace unmanaged servers of the same name. */
  force: boolean;
  /** Package entries to move to the newest version in range. */
  update?: ReadonlySet<string>;
  /**
   * Resolve a package version that the lock does not pin. `list` turns this off so it needs no
   * network; an unpinned package is then reported as `missing`.
   */
  resolve: boolean;
  /** List incompatible targets instead of failing on an adapter's render error. */
  reportUnsupported?: boolean;
}

/**
 * Compares the manifest with the lock and the harness files. It reads harness files and the npm
 * registry, and writes nothing. Every server is rendered for every target here, so an entry that a
 * harness cannot express stops the command before any file changes.
 */
export async function planServers(workspace: Workspace, options: PlanOptions): Promise<Plan> {
  const declared = Object.entries(workspace.manifest.mcp).filter(
    ([name]) => options.update === undefined || options.update.has(name)
  );

  const active = await getActiveAdapters(workspace);
  const acting = getActingAdapters(workspace, active);
  const actions: Array<Action> = [];
  const locked: Record<string, LockedServer> = options.update ? { ...workspace.lock.mcp } : {};
  const rows: Array<ServerRow> = [];
  const clashes: Array<string> = [];
  let hasTargets = false;

  for (const [name, { declaredIn, entry }] of declared) {
    // oxlint-disable-next-line no-await-in-loop
    const targets = await getTargets(workspace, name, entry, active);
    hasTargets ||= targets.length > 0;

    const row = {
      declaredIn: describeLocation(declaredIn),
      harnesses: targets.map((adapter) => adapter.id),
      name,
      source: describeEntry(entry),
    };

    // One entry at a time keeps registry errors in manifest order.
    // oxlint-disable-next-line no-await-in-loop
    const pin = await lockEntry(workspace, name, entry, options);

    if (pin === "unpinned") {
      rows.push({ ...row, status: "missing" });
      continue;
    }

    // oxlint-disable-next-line no-await-in-loop
    const declaredTargets = await getDeclaredTargets(workspace, name, entry, active);
    const previousOwned = workspace.lock.mcp[name]?.owned;

    const onlySelfManaged =
      targets.length > 0
        ? targets.every((adapter) => adapter.mcp.isManaged !== undefined)
        : previousOwned === false ||
          (previousOwned === undefined &&
            declaredTargets.length > 0 &&
            declaredTargets.every((adapter) => adapter.mcp.isManaged !== undefined));

    locked[name] = onlySelfManaged ? { ...pin, owned: false } : pin;
    const server = createServer(name, entry, pin.version);
    // oxlint-disable-next-line no-await-in-loop
    const found = await planServer(workspace, server, targets, options);
    actions.push(...found.actions);
    clashes.push(...found.clashes);
    const result: ServerRow = { ...row, status: found.status };

    if (found.issues.length > 0) {
      result.issues = found.issues;
    }

    rows.push(result);
  }

  const cleanup = await planCleanup(workspace, acting, active, options.update);
  const untracked = await findUntracked(workspace, acting);

  // A limited cleanup must retain ownership while another harness still holds the server.
  const excluded = active.filter(
    (adapter) => !acting.includes(adapter) && adapter.mcp.supportsScope?.(workspace.scope) !== false
  );

  for (const adapter of excluded) {
    // oxlint-disable-next-line no-await-in-loop
    const remaining = await listHarness(workspace, adapter);

    for (const server of remaining) {
      const previous = workspace.lock.mcp[server.name];

      if (
        previous !== undefined &&
        // oxlint-disable-next-line no-await-in-loop
        (await isAdapterManaged(workspace, adapter, server.name))
      ) {
        const current = locked[server.name];

        if (current === undefined) {
          locked[server.name] = previous;
        } else if (adapter.mcp.isManaged === undefined && current.owned === false) {
          const { owned: _dropped, ...ownedByLegacy } = current;
          locked[server.name] = ownedByLegacy;
        }
      }
    }
  }

  return {
    actions: [...cleanup.actions, ...actions],
    clashes,
    hasTargets,
    isLockStale: !isSameLock(workspace.lock.mcp, locked),
    locked,
    rows: [...rows, ...untracked],
    staleClaims: cleanup.staleClaims,
  };
}

/**
 * The adapters that participate in this run. Opt-in adapters only participate when explicitly
 * targeted by `--agent`, referenced in the manifest, or still owning servers in this scope.
 */
async function getActiveAdapters(workspace: Workspace) {
  const active: Array<Adapter> = [];

  for (const adapter of AllAdapters) {
    if (!adapter.optIn) {
      active.push(adapter);
      continue;
    }

    const isReferenced =
      workspace.flags.agents?.includes(adapter.id) === true ||
      workspace.manifest.agents?.includes(adapter.id) === true ||
      Object.values(workspace.manifest.mcp).some(
        ({ entry }) => entry.agents?.includes(adapter.id) === true
      );

    // oxlint-disable-next-line no-await-in-loop
    if (isReferenced || (await adapter.mcp.hasManaged?.(workspace.scope)) === true) {
      active.push(adapter);
    }
  }

  return active;
}

/** The adapters this run may change: all active ones, or the ones `--agent` names. */
function getActingAdapters(workspace: Workspace, active: Array<Adapter>) {
  const limit = workspace.flags.agents;

  return limit ? AllAdapters.filter((adapter) => limit.includes(adapter.id)) : active;
}

async function getTargets(
  workspace: Workspace,
  name: string,
  entry: McpEntry,
  active: Array<Adapter>
) {
  const base = selectAdapters({
    entry: entry.agents,
    flag: workspace.flags.agents,
    manifest: workspace.manifest.agents,
  });

  if (
    entry.agents !== undefined ||
    workspace.manifest.agents !== undefined ||
    workspace.flags.agents !== undefined
  ) {
    return base;
  }

  return await withOptedInTargets(workspace, name, base, active);
}

/** The harnesses that should hold the entry when no `--agent` flag limits the run. */
async function getDeclaredTargets(
  workspace: Workspace,
  name: string,
  entry: McpEntry,
  active: Array<Adapter>
) {
  const base = selectAdapters({
    entry: entry.agents,
    flag: undefined,
    manifest: workspace.manifest.agents,
  });

  if (entry.agents !== undefined || workspace.manifest.agents !== undefined) {
    return base;
  }

  return await withOptedInTargets(workspace, name, base, active);
}

/** Keeps an opt-in adapter targeted for a server it already owns when the manifest lists no `agents`. */
async function withOptedInTargets(
  workspace: Workspace,
  name: string,
  base: Array<Adapter>,
  active: Array<Adapter>
) {
  const extras: Array<Adapter> = [];

  for (const adapter of active) {
    if (
      adapter.optIn &&
      !base.includes(adapter) &&
      // oxlint-disable-next-line no-await-in-loop
      (await isAdapterManaged(workspace, adapter, name))
    ) {
      extras.push(adapter);
    }
  }

  return extras.length === 0 ? base : [...base, ...extras];
}

/** Decides the lock record of an entry: its hash and, for a package, the pinned version. */
async function lockEntry(
  workspace: Workspace,
  name: string,
  entry: McpEntry,
  options: PlanOptions
): Promise<LockedServer | "unpinned"> {
  const hash = hashEntry(entry);
  const packageName = getPackageName(entry);

  if (packageName === undefined || !("package" in entry)) {
    return { hash };
  }

  const previous = workspace.lock.mcp[name];
  const isUpdated = options.update?.has(name);

  const canKeep =
    !isUpdated &&
    previous?.version !== undefined &&
    previous.package === entry.package &&
    isVersionInRange(previous.version, entry.version);

  if (canKeep) {
    return { hash, package: entry.package, version: previous.version };
  }

  if (!options.resolve) {
    return "unpinned";
  }

  if (workspace.flags.frozen) {
    throw new OperationError(
      `The lock has no usable version for mcp.${name}. A frozen run does not resolve versions.`
    );
  }

  const version = await resolveVersion(packageName, entry.version);

  return { hash, package: entry.package, version };
}

async function planServer(
  workspace: Workspace,
  server: McpServer,
  targets: Array<Adapter>,
  options: PlanOptions
) {
  const actions: Array<Action> = [];
  const clashes: Array<string> = [];
  const statuses: Array<Status> = [];
  const issues: NonNullable<ServerRow["issues"]> = [];

  for (const adapter of targets) {
    let rendered;

    try {
      rendered = adapter.mcp.render(server);
    } catch (error) {
      if (!options.reportUnsupported || !(error instanceof OperationError)) {
        throw error;
      }

      issues.push({ harness: adapter.id, message: error.message });
      continue;
    }

    // Harness files are few and local; reading them in order keeps the plan deterministic.
    // oxlint-disable-next-line no-await-in-loop
    const existing = await findHarness(workspace, adapter, server.name);
    // oxlint-disable-next-line no-await-in-loop
    const isManaged = await isAdapterManaged(workspace, adapter, server.name);

    const reason = getReason(adapter, existing?.config, rendered, options.force);
    const isClash = existing !== undefined && !isManaged && !options.force;

    if (isClash) {
      clashes.push(`${adapter.id}: ${server.name}`);
    } else if (reason !== undefined) {
      actions.push({ adapter, kind: "add", reason, server });
    }

    statuses.push(reason === "forced" || reason === undefined ? "ok" : reason);
  }

  return {
    actions,
    clashes,
    issues,
    status: issues.length > 0 ? ("unsupported" as const) : summarize(statuses),
  };
}

function getReason(
  adapter: Adapter,
  existing: HarnessConfig,
  rendered: ConfigTable,
  force: boolean
): "missing" | "modified" | "forced" | undefined {
  if (existing === undefined) {
    return "missing";
  }

  if (force) {
    return "forced";
  }

  const same = adapter.mcp.isSameConfig
    ? adapter.mcp.isSameConfig(existing, rendered)
    : isSameValue(existing, rendered);

  return same ? undefined : "modified";
}

type HarnessConfig = Parameters<typeof isSameValue>[0];

/** One status for a server that several harnesses hold: the most urgent one. */
function summarize(statuses: Array<Status>): Status {
  if (statuses.includes("missing")) {
    return "missing";
  }

  return statuses.includes("modified") ? "modified" : "ok";
}

/**
 * Finds managed servers in harnesses that should no longer hold them: the entry left the manifest,
 * or the harness is no longer a target. It asks every adapter, because the lock holds no harness
 * data.
 */
async function planCleanup(
  workspace: Workspace,
  acting: Array<Adapter>,
  active: Array<Adapter>,
  update?: ReadonlySet<string>
): Promise<{ actions: Array<Action>; staleClaims: Array<{ adapter: Adapter; name: string }> }> {
  const actions: Array<Action> = [];
  const staleClaims: Array<{ adapter: Adapter; name: string }> = [];

  for (const adapter of acting) {
    // oxlint-disable-next-line no-await-in-loop
    const servers = await listHarness(workspace, adapter);
    const present = new Set(servers.map((server) => server.name));

    for (const server of servers) {
      if (update && !update.has(server.name)) {
        continue;
      }

      // oxlint-disable-next-line no-await-in-loop
      const isManaged = await isAdapterManaged(workspace, adapter, server.name);
      const declared = workspace.manifest.mcp[server.name];
      // oxlint-disable-next-line no-await-in-loop
      const isTarget = await isTargeted(workspace, server.name, declared?.entry, adapter, active);

      if (isManaged && !isTarget) {
        actions.push({ adapter, kind: "remove", name: server.name });
      }
    }

    if (adapter.mcp.listManaged !== undefined) {
      // oxlint-disable-next-line no-await-in-loop
      const managed = await adapter.mcp.listManaged(workspace.scope);

      for (const name of managed) {
        if ((update && !update.has(name)) || present.has(name) || isPeerServer(workspace, name)) {
          continue;
        }

        const declared = workspace.manifest.mcp[name];
        // oxlint-disable-next-line no-await-in-loop
        const isTarget = await isTargeted(workspace, name, declared?.entry, adapter, active);

        if (!isTarget) {
          staleClaims.push({ adapter, name });
        }
      }
    }
  }

  return { actions, staleClaims };
}

async function isTargeted(
  workspace: Workspace,
  name: string,
  entry: McpEntry | undefined,
  adapter: Adapter,
  active: Array<Adapter>
) {
  if (entry === undefined) {
    return false;
  }

  const declared = await getDeclaredTargets(workspace, name, entry, active);

  if (declared.includes(adapter)) {
    return true;
  }

  const targets = await getTargets(workspace, name, entry, active);

  return targets.includes(adapter);
}

/** Servers in harness files that agentsrc neither manages nor declares. */
async function findUntracked(
  workspace: Workspace,
  acting: Array<Adapter>
): Promise<Array<ServerRow>> {
  const harnesses = new Map<string, Array<HarnessId>>();

  for (const adapter of acting) {
    // oxlint-disable-next-line no-await-in-loop
    const servers = await listHarness(workspace, adapter);

    for (const server of servers) {
      // A name of the other manifest is not untracked here, and must never be offered for import.
      const isKnown =
        // oxlint-disable-next-line no-await-in-loop
        (await isAdapterManaged(workspace, adapter, server.name)) ||
        server.name in workspace.manifest.mcp ||
        workspace.peer?.mcp.has(server.name) === true;

      if (!isKnown) {
        harnesses.set(server.name, [...(harnesses.get(server.name) ?? []), adapter.id]);
      }
    }
  }

  return [...harnesses].map(([name, ids]) => ({
    declaredIn: undefined,
    harnesses: ids,
    name,
    source: "",
    status: "untracked",
  }));
}

async function isAdapterManaged(workspace: Workspace, adapter: Adapter, name: string) {
  if (adapter.mcp.isManaged !== undefined) {
    return !isPeerServer(workspace, name) && (await adapter.mcp.isManaged(workspace.scope, name));
  }

  const pin = workspace.lock.mcp[name];

  return pin !== undefined && pin.owned !== false;
}

/** Adapters with their own ownership store need the layer's lock to identify a pending handoff. */
function isPeerServer(workspace: Workspace, name: string) {
  return workspace.peer?.mcp.has(name) === true && workspace.lock.mcp[name] === undefined;
}

function describeEntry(entry: McpEntry) {
  if ("package" in entry) {
    return entry.version ? `${entry.package}@${entry.version}` : entry.package;
  }

  return "url" in entry ? entry.url : [entry.command, ...(entry.args ?? [])].join(" ");
}

function isSameLock(current: Record<string, LockedServer>, next: Record<string, LockedServer>) {
  const names = Object.keys(next);

  return (
    names.length === Object.keys(current).length &&
    names.every((name) => {
      const before = current[name];
      const after = next[name];

      return (
        before?.hash === after?.hash &&
        (before?.owned ?? true) === (after?.owned ?? true) &&
        before?.package === after?.package &&
        before?.version === after?.version
      );
    })
  );
}

/**
 * The servers that a harness holds. In a dry run, the changes that earlier steps of the command
 * planned are applied first, so a later plan sees what a real run would leave.
 */
async function listHarness(workspace: Workspace, adapter: Adapter): Promise<Array<HarnessServer>> {
  const servers = await adapter.mcp.list(workspace.scope);
  const changes = workspace.simulated?.servers.get(getSimulationKey(workspace, adapter));

  if (changes === undefined) {
    return servers;
  }

  const kept = servers.filter((server) => !changes.has(server.name));

  const written = [...changes].flatMap(([name, config]) =>
    config === undefined ? [] : [{ config, name }]
  );

  return [...kept, ...written];
}

async function findHarness(workspace: Workspace, adapter: Adapter, name: string) {
  const servers = await listHarness(workspace, adapter);

  return servers.find((server) => server.name === name);
}

/**
 * Identifies one harness config. Both layers of a checkout write the same project config of most
 * harnesses, so a change one layer plans is seen by the other; Claude Code keeps them apart.
 */
function getSimulationKey(workspace: Workspace, adapter: Adapter) {
  return `${adapter.id}\0${adapter.mcp.location(workspace.scope)}`;
}

/**
 * Records a dry run's plan as if it had been applied: the harness changes, in order, and the lock.
 * A later step of the same command then plans from that state.
 */
export function simulatePlan(workspace: Workspace, actions: Array<Action>, locked: Plan["locked"]) {
  const { simulated } = workspace;

  if (simulated === undefined) {
    return;
  }

  for (const action of actions) {
    const key = getSimulationKey(workspace, action.adapter);
    const changes = simulated.servers.get(key) ?? new Map<string, HarnessConfig | undefined>();
    simulated.servers.set(key, changes);

    if (action.kind === "remove") {
      changes.set(action.name, undefined);
    } else {
      changes.set(action.server.name, action.adapter.mcp.render(action.server));
    }
  }

  workspace.lock = { ...workspace.lock, mcp: locked };
  simulated.locks.set(agentsLockPath(workspace.scope), locked);
}

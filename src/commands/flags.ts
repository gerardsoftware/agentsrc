import { defineFlag } from "crustjs";
import type { FlagsDef } from "crustjs";

import { UsageError } from "#errors.ts";
import { HarnessIds } from "#harness/ids.ts";
import type { HarnessId } from "#harness/ids.ts";
import type { ListEntry } from "#interactive/panel.ts";
import { installServers, pruneServers } from "#mcp/index.ts";
import { pruneSkills } from "#skills/index.ts";
import { Ui } from "#ui.ts";
import { hasLocalLayer, loadLocalWorkspace, loadWorkspace, releasePeerNames } from "#workspace.ts";
import type { Workspace } from "#workspace.ts";

export const NegatableFlag = defineFlag({ type: "boolean", negatable: true });

/** Flags that every command accepts. */
export const CommonFlagDefs = {
  agent: {
    description: `Limit the run to these harnesses: ${HarnessIds.join(", ")}`,
    multiple: true,
    short: "a",
    type: "string",
  },
  "dry-run": { description: "Print the plan. Write nothing.", ...NegatableFlag },
  global: { description: "Use global scope", short: "g", ...NegatableFlag },
  yes: { description: "Skip confirmation prompts", short: "y", ...NegatableFlag },
} as const satisfies FlagsDef;

/** Flags of `sync` and `install`. */
export const InstallFlagDefs = {
  force: {
    description: "Reinstall everything. Replace unmanaged MCP entries of the same name.",
    ...NegatableFlag,
  },
  "frozen-lockfile": {
    description: "Fail if anything is out of date, and write nothing. Default when CI is set.",
    ...NegatableFlag,
  },
} as const satisfies FlagsDef;

/** Flags of the commands that write one manifest: `add`, `update`, `remove`, `install <source>`. */
export const LocalFlagDef = {
  local: {
    description: "Use .agents/agents.local.toml in the selected scope",
    short: "l",
    ...NegatableFlag,
  },
} as const satisfies FlagsDef;

export const ForceFlagDef = {
  force: { description: "Replace an entry of the same name", ...NegatableFlag },
} as const satisfies FlagsDef;

export const JsonFlagDef = {
  json: { description: "Machine-readable output", ...NegatableFlag },
} as const satisfies FlagsDef;

export const ListFlagDefs = {
  ...JsonFlagDef,
  verbose: { description: "Show full references and harnesses on each row", ...NegatableFlag },
} as const satisfies FlagsDef;

export const InteractiveFlagDef = {
  interactive: { description: "Choose from a searchable list", short: "i", ...NegatableFlag },
} as const satisfies FlagsDef;

export const MutationFlagDefs = {
  ...JsonFlagDef,
  verbose: { description: "Show paths affected by changes", ...NegatableFlag },
} as const satisfies FlagsDef;

export function startMutation(flags: {
  "dry-run": boolean | undefined;
  json: boolean | undefined;
  verbose: boolean | undefined;
}) {
  Ui.configureLedger(flags["dry-run"] ?? false, flags.json ?? false, flags.verbose ?? false);
}

interface ParsedFlags {
  agent: Array<string> | undefined;
  "dry-run": boolean | undefined;
  global: boolean | undefined;
  local?: boolean | undefined;
  yes: boolean | undefined;
  "frozen-lockfile"?: boolean | undefined;
}

/**
 * Loads the workspace for a command. Only `sync` and `install` pass `frozen-lockfile`; for them
 * the default is frozen when `CI` is set.
 */
export async function openWorkspace(flags: ParsedFlags) {
  const isInstall = "frozen-lockfile" in flags;
  const frozen = flags["frozen-lockfile"] ?? (isInstall && Boolean(process.env.CI));

  return await loadWorkspace({
    agents: parseAgents(flags.agent),
    dryRun: flags["dry-run"] ?? false,
    frozen,
    global: flags.global ?? false,
    local: flags.local ?? false,
    yes: flags.yes ?? false,
  });
}

/**
 * Opens the local layer when it exists. `sync`, `list` and `install` without a source cover
 * both manifests in the selected scope. A dry run can pass skill names that its shared plan removes.
 */
export async function openLocalLayer(
  shared: Workspace,
  removedSkills?: Set<string>
): Promise<Workspace | undefined> {
  if (!hasLocalLayer(shared.scope.root)) {
    return undefined;
  }

  const local = await loadLocalWorkspace(shared);

  if (removedSkills?.size) {
    releasePeerNames(local, { skills: removedSkills });
  }

  return local;
}

/**
 * Before a shared install, the local layer gives up the names that its lock still owns although
 * its manifest no longer declares them. Otherwise a name that the shared manifest now uses would
 * stop the shared install, and the local cleanup after it would never run.
 */
export async function pruneLocalLayer(
  shared: Workspace,
  domains: { skills: boolean; mcp: boolean }
): Promise<void> {
  const local = await openLocalLayer(shared);

  if (local === undefined) {
    return;
  }

  const skills = domains.skills ? await pruneSkills(local) : new Set<string>();
  const mcp = domains.mcp ? await pruneServers(local) : new Set<string>();
  releasePeerNames(shared, { mcp, skills });
}

/**
 * Before a real run installs the shared MCP servers and then the local ones, plans both steps as
 * a silent dry run. A step that would fail, such as a local server that a shared one hands over to
 * a harness config that Git does not ignore, then stops the run before the shared step removes
 * anything. Writes nothing.
 */
export async function preflightServers(shared: Workspace, options: { force: boolean }) {
  const canWrite = !shared.flags.dryRun && !shared.flags.frozen;

  if (!canWrite || !hasLocalLayer(shared.scope.root)) {
    return;
  }

  const preview: Workspace = {
    ...shared,
    flags: { ...shared.flags, dryRun: true },
    simulated: { locks: new Map(), servers: new Map() },
  };

  await Ui.capture(
    () => {
      // The real run reports the plan as it applies it.
    },
    async () => {
      await installServers(preview, options);
      const local = await openLocalLayer(preview);

      if (local !== undefined) {
        await installServers(local, options);
      }
    }
  );
}

/** `--agent` accepts repeated flags and comma-separated ids. */
export function parseAgents(values: Array<string> | undefined): Array<HarnessId> | undefined {
  if (values === undefined || values.length === 0) {
    return undefined;
  }

  const ids = values.flatMap((value) => value.split(",")).map((id) => id.trim());

  return ids.map((id) => {
    const known = HarnessIds.find((harness) => harness === id);

    if (known === undefined) {
      throw new UsageError(`Unknown harness \`${id}\`. Known harnesses: ${HarnessIds.join(", ")}.`);
    }

    return known;
  });
}

/**
 * True when a person can answer the list prompts. The lists draw on stdout, so it must be a
 * terminal too. A `dumb` terminal cannot move the cursor, which the lists need to redraw.
 */
export function canPrompt() {
  return Ui.isInteractive() && Boolean(process.stdout.isTTY) && process.env.TERM !== "dumb";
}

/** Fails unless a person can answer prompts. `command` is what they ran, such as `skills list -i`. */
export function assertCanPrompt(command: string) {
  if (!canPrompt()) {
    throw new UsageError(`arc ${command} needs an interactive terminal.`);
  }
}

/**
 * Asks which entries `update -i` or `remove -i` acts on, in a full-screen checklist. A removal is
 * confirmed there unless `--yes` or `--dry-run` is set. Returns none when nothing is offered or
 * chosen, and says so; the caller then stops.
 */
export async function chooseNames(
  workspace: Workspace,
  checklist: {
    title: string;
    verb: "update" | "remove";
    entries: Array<ListEntry>;
    /** What to say when nothing can be chosen, such as "No skills to update." */
    empty: string;
  }
) {
  if (checklist.entries.length === 0) {
    Ui.info(checklist.empty);

    return [];
  }

  // The panel loads only for interactive commands, so other commands start without it.
  const { chooseEntries } = await import("#interactive/checklist.ts");

  const names = await chooseEntries({
    title: checklist.title,
    verb: checklist.verb,
    entries: checklist.entries,
    confirm: checklist.verb === "remove" && !workspace.flags.yes && !workspace.flags.dryRun,
  });

  if (names.length === 0) {
    Ui.info("Nothing selected.");
  }

  return names;
}

/** True when a removal picked in `list -i` should be confirmed there. */
export function shouldConfirmRemoval(workspace: Workspace) {
  return !workspace.flags.yes && !workspace.flags.dryRun;
}

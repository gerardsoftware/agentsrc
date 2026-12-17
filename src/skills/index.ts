import path from "node:path";

import { OperationError, UsageError } from "#errors.ts";
import { describeHarnesses } from "#harness/ids.ts";
import type { HarnessId } from "#harness/ids.ts";
import { AllSkillAdapters } from "#harness/registry.ts";
import { listSkillDirs } from "#harness/skill-dirs.ts";
import { displayPath, displaySource } from "#ledger.ts";
import {
  assertExcludable,
  assertPrivatePaths,
  dropStaleExclusions,
  excludeLocalPaths,
  releaseLocalPaths,
} from "#local/git.ts";
import { createAgentsLock, readAgentsLock } from "#lock/agents-lock.ts";
import { writeSkillsLock } from "#lock/skills-lock.ts";
import {
  commitManifestChange,
  prepareManifestEntries,
  prepareManifestRemoval,
} from "#manifest/edit.ts";
import type { ManifestChange } from "#manifest/edit.ts";
import { describeLocation } from "#manifest/load.ts";
import type { SkillEntry } from "#manifest/schema.ts";
import { agentsLockPath, manifestPath, skillsDir, skillsLockPath } from "#scope.ts";
import type { Scope } from "#scope.ts";
import {
  canSkipUpdate,
  checkUpstream,
  applySkills,
  reportSkillChanges,
  getPinnedEntry,
  hasCommitPin,
  prepareSkills,
} from "#skills/apply.ts";
import type { PreparedSkill } from "#skills/apply.ts";
import { assertSkillName, discoverSkills, filterSkills, sanitizeName } from "#skills/discover.ts";
import type { DiscoveredSkill } from "#skills/discover.ts";
import { createSourceCache } from "#skills/fetch.ts";
import type { SourceCache } from "#skills/fetch.ts";
import {
  declareSkills,
  getSkillPaths,
  getSkillState,
  loadSkillsLock,
  planSkills,
} from "#skills/plan.ts";
import type { DeclaredSkill, SkillPlan } from "#skills/plan.ts";
import { parseSource, toManifestSource } from "#skills/source.ts";
import type { ParsedSource } from "#skills/source.ts";
import { Ui } from "#ui.ts";
import type { ListItem, UiMessage } from "#ui.ts";
import { getValue, isTable } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import { readText } from "#util/read-text.ts";
import { parseToml } from "#util/toml-edit.ts";
import { describePeerName, reloadWorkspace, saveLock, withLocalState } from "#workspace.ts";
import type { Workspace } from "#workspace.ts";

/** One row of `skills list`. */
export interface SkillRow {
  name: string;
  /** The declared source, or the locked one for an untracked skill. Unset when nothing records it. */
  source: string | undefined;
  status: "ok" | "modified" | "missing" | "untracked";
  /** The manifest that declared the skill, for an entry that comes from `extends`. */
  declaredIn: string | undefined;
  /** True for a skill of the local manifest. */
  local: boolean;
  harnesses?: Array<HarnessId>;
}

/**
 * Makes the installed skills match the resolved manifest: installs what is missing or changed,
 * restores what was edited, and removes managed skills that are no longer declared.
 * A dry run returns the skill names that the plan removes.
 */
export async function installSkills(
  workspace: Workspace,
  options: { force: boolean; checkUpdates?: boolean }
): Promise<Set<string> | undefined> {
  return await withSkillInstalls(workspace, (install) => install(workspace, options));
}

interface SkillCheck {
  scope: Scope;
  lock: SkillPlan["lock"];
  skills: Array<DeclaredSkill>;
}

/** Check both layers together after all skill and MCP writes release the workspace lock. */
export async function withSkillInstalls<T>(
  shared: Workspace,
  run: (install: typeof installSkills) => Promise<T>
) {
  const checks: Array<SkillCheck> = [];

  const result = await withLocalState(shared, () =>
    run((workspace, { force, checkUpdates = true }) =>
      runInstall(workspace, {
        force,
        refresh: new Set(),
        checks: checkUpdates ? checks : undefined,
      })
    )
  );

  if (checks.length > 0) {
    const cache = createSourceCache(AbortSignal.timeout(5000));

    try {
      const outcomes = await withSkillCheck(() =>
        Promise.all(checks.map((check) => checkOutdated(check, cache)))
      );

      for (const outcome of outcomes) {
        reportOutdated(outcome);
      }
    } finally {
      await cache.dispose();
    }
  }

  return result;
}

/** Adds the skills of `source` to the manifest, one entry per skill, then installs. */
export async function addSkills(
  workspace: Workspace,
  source: string,
  options: {
    skills: Array<string> | undefined;
    rename: string | undefined;
    copy: boolean;
    list: boolean;
    force: boolean;
  }
) {
  if (options.rename !== undefined) {
    assertSkillName(options.rename, "--rename");
  }

  const parsed = parseSource(source, { cwd: process.cwd() });
  const cache = createSourceCache();

  if (!options.list) {
    Ui.step(`Source: ${Ui.code(displaySource(source))}`);
  }

  try {
    const fetched = await cache.fetch(parsed, parsed.ref);

    const requested =
      options.skills ?? (parsed.skillFilter === undefined ? undefined : [parsed.skillFilter]);

    const found = await discoverSkills(fetched.root, { requested, subpath: parsed.subpath });

    if (found.length === 0) {
      throw new OperationError(`No skills found in ${source}.`);
    }

    if (!options.list) {
      Ui.step(
        `Found ${Ui.style("green", String(found.length))} ${found.length === 1 ? "skill" : "skills"}`
      );
    }

    if (options.list) {
      for (const skill of found) {
        Ui.print(`${skill.name}  ${skill.description}`);
      }

      return;
    }

    const selected = await selectSkills(found, requested);

    if (options.rename !== undefined && selected.length !== 1) {
      throw new UsageError(
        `--rename needs exactly one skill, but ${selected.length} are selected.`
      );
    }

    const entries = selected.map((skill) => {
      const name = options.rename ?? sanitizeName(skill.name);

      const entry = createEntry(workspace, parsed, {
        copy: options.copy,
        skill: options.rename === undefined ? undefined : skill.name,
      });

      return { entry, name };
    });

    // The manifest is read, planned, written and installed while no other run changes the layer.
    await withLocalState(workspace, async () => {
      const change = await prepareManifestEntries(workspace.manifestFile, "skills", entries, {
        force: options.force,
        selectReplacements: (names) => selectSkillReplacements(workspace, names),
      });

      const pending = entries.filter(({ name }) => !change.skipped.has(name));

      if (change.skipped.size > 0) {
        const skipped = [...change.skipped].map((name) => Ui.code(name)).join(", ");
        Ui.warn(
          `Skipped ${skipped} (already in the manifest). Use ${Ui.code("--force")} to replace existing entries.`
        );
      }

      if (pending.length === 0) {
        Ui.trackChanges(workspace.flags.dryRun);

        return;
      }

      const current = await reloadWorkspace(workspace);
      const lock = await readAgentsLock(current.scope);

      if ((await readText(change.file)) !== change.original) {
        throw new OperationError(
          `${change.file} changed during skills add. Run the command again.`
        );
      }

      const refreshed = {
        ...current,
        hasLock: lock !== undefined,
        lock: lock ?? createAgentsLock(),
      };

      const updated = withDeclaredEntries(refreshed, pending);
      await runInstall(updated, { cache, force: options.force, refresh: change.replaced, change });
    });
  } finally {
    await cache.dispose();
  }
}

/** Checks upstream for the named skills or every managed skill and advances changed pins. */
export async function updateSkills(workspace: Workspace, names: Array<string>) {
  await withLocalState(workspace, async () => {
    await runUpdate(workspace, names);
  });
}

async function runUpdate(workspace: Workspace, names: Array<string>) {
  const declared = new Set(Object.keys(workspace.manifest.skills));
  const unknown = names.filter((name) => !declared.has(name));

  if (unknown.length > 0) {
    throw unknownSkills(workspace, unknown);
  }

  const refresh = names.length > 0 ? new Set(names) : declared;

  await runInstall(workspace, {
    force: false,
    refresh,
    operation: "update",
    skipMissing: names.length === 0,
  });
}

/**
 * Prints each skill with its source and status. The local layer adds its own skills, marked as
 * local; the shared listing already reports untracked directories.
 */
export async function listSkills(
  shared: Workspace,
  local: Workspace | undefined,
  options: { json: boolean; verbose?: boolean }
) {
  const rows = await getListedRows(shared, local);

  if (options.json) {
    Ui.json(rows.map(toJsonRow));

    return;
  }

  const scope = shared.scope.kind === "global" ? "global" : "project";
  const install = `arc skills install${scope === "global" ? " -g" : ""}`;

  if (rows.length === 0) {
    Ui.info(`No ${scope} skills yet.`);
    Ui.info(`Add one with ${Ui.code("arc skills add <source>")}.`);

    return;
  }

  Ui.list(
    scope === "global" ? "Global Skills" : "Project Skills",
    rows.map((row) => describeSkillRow(row, shared, options.verbose ?? false))
  );

  const missing = rows.filter((row) => row.status === "missing").length;

  if (missing > 0) {
    const subject = missing === 1 ? "1 skill is" : `${missing} skills are`;
    Ui.info("");
    Ui.info(
      `${subject} missing. Run ${Ui.code(install)} to install ${missing === 1 ? "it" : "them"}.`
    );
  }
}

/** The rows of `skills list`: the shared layer's, then the local layer's own skills. */
export async function getListedRows(shared: Workspace, local: Workspace | undefined) {
  const localRows = local === undefined ? [] : await getSkillRows(local);

  return [
    ...(await getSkillRows(shared)),
    ...localRows.filter((row) => row.status !== "untracked"),
  ].toSorted((left, right) => left.name.localeCompare(right.name));
}

const SkillStatuses = {
  missing: { text: "Missing", tone: "yellow" },
  modified: { text: "Modified", tone: "yellow" },
  untracked: { text: "Untracked", tone: "gray" },
} as const;

/** One list row: the install path, then the agents, the source, and where it was declared. */
export function describeSkillRow(row: SkillRow, shared: Workspace, verbose: boolean): ListItem {
  const source = row.source === undefined ? undefined : displayPath(row.source);
  // A Git source ends with the commit it is pinned to; the list shows it only in --verbose.
  const pinned = source?.match(/^(?<base>.+)[#@](?<ref>[0-9a-f]{7,40})$/iu)?.groups;
  const fields: Array<[string, string]> = [];

  if (row.harnesses?.length) {
    fields.push(["Agents", describeHarnesses(row.harnesses)]);
  }

  if (source !== undefined) {
    fields.push(["Source", pinned?.base ?? source]);
  }

  if (verbose && pinned?.ref !== undefined) {
    fields.push(["Commit", pinned.ref]);
  }

  if (row.declaredIn !== undefined) {
    fields.push(["From", displayPath(row.declaredIn)]);
  }

  if (row.local) {
    fields.push(["Manifest", "Local"]);
  }

  return {
    fields,
    location: displayPath(path.join(skillsDir(shared.scope), row.name)),
    name: row.name,
    status: row.status === "ok" ? undefined : SkillStatuses[row.status],
  };
}

/**
 * Deletes each skill from the scope's manifest, or writes `name = false` for an inherited one,
 * then installs, which removes the files and the lock entries.
 */
export async function removeSkills(workspace: Workspace, names: Array<string>) {
  if (names.length === 0) {
    throw new UsageError("Name at least one skill to remove.");
  }

  await withLocalState(workspace, async () => {
    await runRemove(workspace, names);
  });
}

async function runRemove(workspace: Workspace, names: Array<string>) {
  const ownNames = await Promise.all(names.map((name) => hasOwnEntry(workspace, name)));

  const unknown = names.filter(
    (name, index) => !ownNames[index] && workspace.manifest.skills[name] === undefined
  );

  if (unknown.length > 0) {
    throw unknownSkills(workspace, unknown);
  }

  const manifestOnly = names.filter((name) => !workspace.lock.skills.includes(name));

  const reportManifestRemovals = () => {
    for (const name of new Set(manifestOnly)) {
      Ui.change({
        action: "remove",
        kind: "skill",
        name,
        detail: displayPath(workspace.manifestFile),
      });
    }
  };

  const skills = Object.fromEntries(
    Object.entries(workspace.manifest.skills).filter(([name]) => !names.includes(name))
  );

  const candidate = { ...workspace, manifest: { ...workspace.manifest, skills } };
  const change = await prepareManifestRemoval(workspace, "skills", names);
  await runInstall(candidate, { force: false, refresh: new Set(), change });
  reportManifestRemovals();
}

async function withSkillCheck<T>(check: () => Promise<T>) {
  const progress = Ui.isInteractive() ? Ui.spinner() : undefined;

  if (!progress) {
    return await check();
  }

  const buffered: Array<UiMessage> = [];
  progress.start("Checking for skill updates");

  try {
    return await Ui.capture((message) => {
      buffered.push(message);
    }, check);
  } finally {
    progress.clear();

    for (const message of buffered) {
      if (message.kind === "warning") {
        Ui.warn(message.text);
      } else {
        Ui.info(message.text);
      }
    }
  }
}

interface OutdatedReport {
  scope: Scope;
  failed: Array<DeclaredSkill>;
  outdated: Array<DeclaredSkill>;
}

async function checkOutdated(
  { scope, lock, skills }: SkillCheck,
  cache: SourceCache
): Promise<OutdatedReport> {
  const results = await Promise.allSettled(
    skills.map((skill) => checkUpstream(lock, skill, cache))
  );

  const failed = skills.filter((_, index) => results[index]?.status === "rejected");

  const outdated = skills.filter((_, index) => {
    const result = results[index];

    return result?.status === "fulfilled" && result.value;
  });

  return { failed, outdated, scope };
}

function reportOutdated({ failed, outdated, scope }: OutdatedReport) {
  if (failed.length > 0 || outdated.length > 0) {
    Ui.noChanges("No installation changes");
  }

  if (failed.length > 0) {
    Ui.warn(`Could not check for updates to ${failed.map(({ name }) => name).join(", ")}.`);
  }

  if (outdated.length > 0) {
    const command = `arc skills update${scope.kind === "global" ? " -g" : ""}${scope.local ? " --local" : ""}`;

    Ui.warn(
      `Outdated skills: ${outdated.map(({ name }) => name).join(", ")}. Run ${Ui.code(command)}.`
    );
  }
}

interface InstallOptions {
  skipMissing?: boolean;
  checks?: Array<SkillCheck>;
  operation?: "update";
  force: boolean;
  /** Skills whose `ref` is resolved again. */
  refresh: Set<string>;
  /** Sources that this command has already fetched. */
  cache?: SourceCache;
  change?: ManifestChange;
}

async function prepareInstall(
  workspace: Workspace,
  plan: SkillPlan,
  options: InstallOptions,
  cache: SourceCache,
  skipped: Set<string>
) {
  if (options.operation !== "update") {
    const { prepared } = await prepareSkills(plan.lock, plan.actions, cache);

    return { prepared, change: options.change };
  }

  const original = await readText(workspace.manifestFile);

  const { prepared, missing } = await withSkillCheck(() =>
    prepareSkills(plan.lock, plan.actions, cache, {
      names: options.refresh,
      skipMissing: options.skipMissing === true,
    })
  );

  if (missing.length > 0) {
    skipMissingPins(plan, skipped, missing);
  }

  const pins = prepared.flatMap(({ action: { skill }, fields }) =>
    fields.ref !== undefined && fields.ref !== skill.source.ref
      ? [{ name: skill.name, entry: { ...skill.entry, ref: fields.ref } }]
      : []
  );

  if (pins.length === 0) {
    return { prepared, change: undefined };
  }

  const change = await prepareManifestEntries(workspace.manifestFile, "skills", pins, {
    force: true,
  });

  if (change.original !== original) {
    throw new OperationError(`${change.file} changed during skills update. Run the command again.`);
  }

  return { prepared, change };
}

/** Missing upstream skills keep even their existing links and local edits. */
function skipMissingPins(plan: SkillPlan, skipped: Set<string>, missing: Array<string>) {
  for (const name of missing) {
    skipped.add(name);
    plan.links.delete(name);
    plan.unlinks.delete(name);
    plan.canonicalLinks.delete(name);
  }

  plan.actions = plan.actions.filter(
    (action) => action.kind === "remove" || !skipped.has(action.skill.name)
  );
  Ui.warn(`Skipped skills missing upstream: ${missing.join(", ")}. Kept their existing pins.`);
  Ui.noChanges("No skills updated");
}

/** A targeted update must leave unrelated edits, links and lock entries intact. */
function getSkippedSkills(workspace: Workspace, options: InstallOptions) {
  if (options.operation !== "update") {
    return options.change?.skipped ?? new Set<string>();
  }

  const names = [...workspace.lock.skills, ...Object.keys(workspace.manifest.skills)];

  return new Set(names.filter((name) => !options.refresh.has(name)));
}

function isCurrentInstall(plan: SkillPlan, options: InstallOptions) {
  return plan.problems.length === 0 && options.operation !== "update" && !options.change;
}

async function runInstall(workspace: Workspace, options: InstallOptions) {
  const { flags } = workspace;
  Ui.trackChanges(flags.dryRun);
  const skipped = getSkippedSkills(workspace, options);
  const declared = declareSkills(workspace, skipped);
  const plan = await planSkills(workspace, declared, { ...options, skipped });
  Ui.describeInventory(
    "skill",
    declared.map((skill) => skill.name)
  );
  warnAboutHarnesses(plan);
  await assertPathsUsable(workspace, plan, declared);

  if (flags.frozen && plan.problems.length > 0) {
    if (!workspace.hasLock) {
      Ui.change({
        action: "add",
        kind: "lock",
        name: displayPath(agentsLockPath(workspace.scope)),
        planned: true,
      });
    }

    if (!plan.lock.exists) {
      Ui.change({
        action: "add",
        kind: "lock",
        name: displayPath(skillsLockPath(workspace.scope)),
        planned: true,
      });
    }

    reportSkillChanges(workspace.scope, plan, undefined, true);
    throw frozenError(plan.problems);
  }

  if (options.checks && !flags.frozen) {
    // A fresh unpinned install has already fetched the latest version.
    const skills = plan.actions.flatMap((action) => {
      if (action.kind === "remove" || action.skill.sourcePaths !== undefined) {
        return [];
      }

      return action.kind === "keep" || (!flags.dryRun && hasCommitPin(action.skill))
        ? [action.skill]
        : [];
    });

    if (skills.length > 0) {
      options.checks.push({ scope: workspace.scope, lock: plan.lock, skills });
    }
  }

  const cache = options.cache ?? createSourceCache();

  try {
    if (flags.dryRun && options.refresh.size === 0) {
      reportSkillChanges(workspace.scope, plan);

      return new Set(
        plan.actions.flatMap((action) => (action.kind === "remove" ? [action.name] : []))
      );
    }

    if (flags.frozen) {
      return;
    }

    const { prepared, change } = isCurrentInstall(plan, options)
      ? { prepared: [], change: undefined }
      : await prepareInstall(workspace, plan, options, cache, skipped);

    if (flags.dryRun) {
      const changed = prepared.filter((item) => !isUpToDate(item));
      reportSkillChanges(
        workspace.scope,
        plan,
        new Set(changed.map((item) => item.action.skill.name))
      );

      return;
    }

    warnChangedSources(prepared);
    const isUnchanged = (item: PreparedSkill) => isUpToDate(item);

    if (workspace.scope.kind === "project" && workspace.scope.local) {
      await excludeLocalPaths(workspace.scope, getLocalPaths(workspace.scope, declared));
    } else if (workspace.scope.kind === "project") {
      // A pruned worktree no longer keeps its paths private, so a shared skill there is published.
      await dropStaleExclusions(workspace.scope.root);
    }

    const apply = async () => {
      await applySkills(workspace.scope, plan, prepared, { isUnchanged, now: new Date() });

      if (workspace.scope.kind === "project" && workspace.scope.local) {
        await releaseLocalPaths(workspace.scope, getReleasedPaths(workspace.scope, plan));
      }

      const names = [
        ...declared.filter((skill) => !skipped.has(skill.name)).map((skill) => skill.name),
        ...workspace.lock.skills.filter((name) => skipped.has(name)),
      ].toSorted((left, right) => left.localeCompare(right));

      if (plan.lock.exists || Object.keys(plan.lock.skills).length > 0) {
        await writeSkillsLock(plan.lock);
      }

      if (workspace.hasLock || names.length > 0) {
        await saveLock(workspace, { ...workspace.lock, skills: names });
      }
    };

    await (change === undefined ? apply() : commitManifestChange(workspace, change, apply));
  } finally {
    if (options.cache === undefined) {
      await cache.dispose();
    }
  }
}

/**
 * Removes the skills that the local lock still owns although the local manifest no longer declares
 * them, and changes nothing else. A shared install that runs next may then use their names. Returns
 * the names that the local layer gives up; a dry run only reports them.
 */
export async function pruneSkills(workspace: Workspace): Promise<Set<string>> {
  return await withLocalState(workspace, async () => await runPrune(workspace));
}

async function runPrune(workspace: Workspace): Promise<Set<string>> {
  const { flags } = workspace;
  const managed = new Set(workspace.lock.skills);
  const stale = [...managed].filter((name) => workspace.manifest.skills[name] === undefined);

  if (stale.length === 0) {
    return new Set();
  }

  if (flags.frozen) {
    throw frozenError(stale.map((name) => `${name} is in agents.lock but not in the manifest.`));
  }

  // Only managed entries are planned, so a new or colliding declaration cannot stop the cleanup.
  const kept = Object.entries(workspace.manifest.skills).filter(([name]) => managed.has(name));

  const candidate: Workspace = {
    ...workspace,
    manifest: { ...workspace.manifest, skills: Object.fromEntries(kept) },
    peer: undefined,
  };

  const full = await planSkills(candidate, declareSkills(candidate), {
    force: false,
    refresh: new Set(),
  });

  const plan: SkillPlan = {
    ...full,
    actions: full.actions.filter((action) => action.kind === "remove"),
    canonicalLinks: new Map(),
    canonicalRepairs: new Set(),
    links: new Map(),
    repairs: new Map(),
    unlinks: new Map(),
  };

  await assertPathsUsable(candidate, plan, []);

  if (flags.dryRun) {
    reportSkillChanges(workspace.scope, plan);

    return new Set(stale);
  }

  await applySkills(workspace.scope, plan, [], { isUnchanged: () => true, now: new Date() });

  if (workspace.scope.kind === "project" && workspace.scope.local) {
    await releaseLocalPaths(workspace.scope, getReleasedPaths(workspace.scope, plan));
  }

  if (plan.lock.exists || Object.keys(plan.lock.skills).length > 0) {
    await writeSkillsLock(plan.lock);
  }

  const owned = workspace.lock.skills.filter((name) => !stale.includes(name));
  await saveLock(workspace, { ...workspace.lock, skills: owned });

  return new Set(stale);
}

/**
 * Checks, before anything is written, every path that the local layer's plan removes or writes. It
 * never deletes or writes a path that Git tracks or stages, or one behind a linked directory.
 */
async function assertPathsUsable(
  workspace: Workspace,
  plan: SkillPlan,
  declared: Array<DeclaredSkill>
) {
  const { scope } = workspace;

  if (scope.kind === "project" && scope.local) {
    await assertPrivatePaths(scope, getRemovedPaths(scope, plan), "remove");
    // The real run lists these paths in info/exclude. A dry run checks that Git would then ignore them.
    await assertExcludable(scope, getLocalPaths(scope, declared));
  }
}

/** The paths that the plan deletes: removed skills and dropped harness copies, as they are now. */
function getRemovedPaths(scope: Scope, plan: SkillPlan) {
  const removed = plan.actions.flatMap((action) =>
    action.kind === "remove"
      ? getSkillPaths(scope, action.name, action.holders).filter(
          (target) => !action.sourcePaths.has(target)
        )
      : []
  );

  const unlinked = [...plan.unlinks].flatMap(([name, adapters]) =>
    getSkillPaths(scope, name, adapters).slice(1)
  );

  return [...new Set([...removed, ...unlinked])];
}

/**
 * Everything the local layer writes: its manifest and locks, and each skill's canonical copy and
 * harness links. The skill paths are the same as in the shared layer, so each is excluded by name.
 */
function getLocalPaths(scope: Scope, declared: Array<DeclaredSkill>) {
  const files = [manifestPath(scope), agentsLockPath(scope), skillsLockPath(scope)];

  const skills = declared.flatMap((skill) => [
    ...getSkillPaths(scope, skill.name, [...skill.targets, ...skill.declaredTargets]),
    ...(skill.sourcePaths ?? []),
  ]);

  return [...new Set([...files, ...skills])];
}

/** Paths the local layer no longer claims. */
function getReleasedPaths(scope: Scope, plan: SkillPlan) {
  const removed = plan.actions.flatMap((action) =>
    action.kind === "remove" ? getSkillPaths(scope, action.name, AllSkillAdapters) : []
  );

  const unlinked = [...plan.unlinks].flatMap(([name, adapters]) =>
    getSkillPaths(scope, name, adapters).slice(1)
  );

  const declared = plan.actions.flatMap((action) =>
    action.kind === "remove" ? [] : [action.skill]
  );

  const kept = new Set(getLocalPaths(scope, declared));

  const formerSources = declared.flatMap((skill) =>
    (plan.previousSources.get(skill.name) ?? []).flatMap((source) =>
      [...source.paths].filter((target) => !kept.has(target))
    )
  );

  return [...new Set([...removed, ...unlinked, ...formerSources])];
}

function unknownSkills(workspace: Workspace, names: Array<string>) {
  const hints = names.map((name) => describePeerName(workspace, "skills", name)).join("");

  return new UsageError(
    `${workspace.manifestFile} declares no skill named ${names.join(", ")}.${hints}`
  );
}

/** Warns when a mutable source can no longer restore its locked content. */
function warnChangedSources(prepared: Array<PreparedSkill>) {
  const changed = prepared.flatMap((item) => {
    const pinned = getPinnedEntry(item);
    const isChecked = pinned !== undefined && pinned.hash !== "";

    return isChecked && pinned.hash !== item.fields.hash ? [item] : [];
  });

  for (const item of changed) {
    if (item.action.kind === "restore") {
      Ui.warn(
        `${item.action.skill.name} no longer matches its lock entry at the source. The new content is installed and locked.`
      );
    }
  }
}

/** An update that found nothing new, for a skill that is installed as locked, writes nothing. */
function isUpToDate(item: PreparedSkill) {
  const { action } = item;

  return canSkipUpdate(action) && getPinnedEntry(item)?.hash === item.fields.hash;
}

function warnAboutHarnesses(plan: SkillPlan) {
  if (plan.hasNoHarness) {
    Ui.warn(
      "No harness was detected or selected, so skills are installed into .agents/skills only. Set `agents` in the manifest."
    );
  }

  for (const leak of plan.universalLeaks) {
    Ui.warn(
      `${leak.name} sets \`agents\`, but ${leak.harnesses.join(" and ")} ${leak.harnesses.length === 1 ? "reads" : "read"} .agents/skills, so ${leak.harnesses.length === 1 ? "it sees" : "they see"} ${leak.name} anyway.`
    );
  }
}

function frozenError(problems: Array<string>) {
  Ui.hint(`Run ${Ui.code("arc sync")} locally, then commit the changes.`);

  return new OperationError(
    [
      "Skills or locks are out of date, and --frozen-lockfile prevents changes.",
      ...problems.map((problem) => `  ${problem}`),
    ].join("\n")
  );
}

async function selectSkillReplacements(workspace: Workspace, names: Array<string>) {
  if (workspace.flags.yes || workspace.flags.dryRun || !Ui.isInteractive()) {
    return [];
  }

  return await Ui.select("Which existing skills do you want to replace?", names.toSorted(), false);
}

async function selectSkills(found: Array<DiscoveredSkill>, requested: Array<string> | undefined) {
  if (requested?.includes("*")) {
    return found;
  }

  if (requested !== undefined) {
    const missing = requested.filter((name) => filterSkills(found, [name]).length === 0);

    if (missing.length > 0) {
      throw new UsageError(
        `The source has no skill named ${missing.join(", ")}. It has: ${listNames(found)}.`
      );
    }

    return filterSkills(found, requested);
  }

  const [only] = found;

  if (found.length === 1 && only !== undefined) {
    return [only];
  }

  if (!Ui.isInteractive()) {
    throw new UsageError(
      `The source has several skills. Choose with --skill, or use '*' for all: ${listNames(found)}.`
    );
  }

  const chosen = await Ui.select(
    "Which skills do you want to add?",
    found.map((skill) => skill.name)
  );

  return filterSkills(found, chosen);
}

function listNames(skills: Array<DiscoveredSkill>) {
  return skills.map((skill) => skill.name).join(", ");
}

function createEntry(
  workspace: Workspace,
  parsed: ParsedSource,
  options: { copy: boolean; skill: string | undefined }
): SkillEntry {
  const manifestDir = path.dirname(workspace.manifestFile);

  return withoutUndefined({
    source: toManifestSource(parsed, manifestDir),
    ref: parsed.ref,
    path: parsed.subpath,
    skill: options.skill,
    copy: options.copy ? true : undefined,
    agents: workspace.flags.agents,
  });
}

function withoutUndefined(entry: SkillEntry): SkillEntry {
  const present = Object.entries(entry).filter(([, value]) => value !== undefined);

  return { source: entry.source, ...Object.fromEntries(present) };
}

/** Overlays own entries using the same local-source anchoring as manifest loading. */
function withDeclaredEntries(
  workspace: Workspace,
  entries: Array<{ name: string; entry: SkillEntry }>
) {
  const declaredIn = { kind: "file", path: workspace.manifestFile } as const;
  const manifestDir = path.dirname(workspace.manifestFile);

  const added = entries.map(({ name, entry }) => {
    const parsed = parseSource(entry.source, { cwd: manifestDir });
    const source = parsed.type === "local" ? parsed.url : entry.source;

    return [name, { declaredIn, entry: { ...entry, source } }] as const;
  });

  return {
    ...workspace,
    manifest: {
      ...workspace.manifest,
      skills: { ...workspace.manifest.skills, ...Object.fromEntries(added) },
    },
  };
}

async function hasOwnEntry(workspace: Workspace, name: string) {
  const text = await readText(workspace.manifestFile);

  if (text === undefined) {
    return false;
  }

  const skills = getValue(parseToml(text, workspace.manifestFile), ["skills"]);

  return isTable(skills) && skills[name] !== undefined;
}

export async function getSkillRows(workspace: Workspace): Promise<Array<SkillRow>> {
  const { scope } = workspace;
  const lock = await loadSkillsLock(scope);
  const managed = new Set(workspace.lock.skills);
  const declared = declareSkills(workspace);
  const declaredNames = new Set(declared.map((skill) => skill.name));

  const declaredRows = await Promise.all(
    declared.map(async (item): Promise<SkillRow> => {
      const { name } = item;
      const location = describeLocation(item.declaredIn);

      const isOwn =
        item.declaredIn.kind === "file" && item.declaredIn.path === workspace.manifestFile;

      return {
        declaredIn: isOwn ? undefined : location,
        local: workspace.scope.local !== undefined,
        name,
        harnesses: item.targets.map((adapter) => adapter.id),
        source: describeSource(item.entry),
        status: await getSkillState(scope, lock, item),
      };
    })
  );

  const onDisk = await listSkillDirs(skillsDir(scope));

  const untrackedNames = new Set([
    ...Object.keys(lock.skills),
    ...onDisk.map((skill) => skill.name),
  ]);

  const untrackedRows = [...untrackedNames].flatMap((name): Array<SkillRow> => {
    // A name of the other manifest is not untracked here, and must never be offered for import.
    if (declaredNames.has(name) || managed.has(name) || workspace.peer?.skills.has(name)) {
      return [];
    }

    return [
      {
        declaredIn: undefined,
        local: false,
        name,
        source: lock.skills[name]?.source,
        status: "untracked",
      },
    ];
  });

  return [...declaredRows, ...untrackedRows].toSorted((left, right) =>
    left.name.localeCompare(right.name)
  );
}

function describeSource(entry: SkillEntry) {
  return entry.ref === undefined ? entry.source : `${entry.source}#${entry.ref}`;
}

function toJsonRow(row: SkillRow): ConfigTable {
  const optional = Object.entries({
    declaredIn: row.declaredIn,
    local: row.local ? true : undefined,
    source: row.source,
  }).filter(([, value]) => value !== undefined);

  return { name: row.name, status: row.status, ...Object.fromEntries(optional) };
}

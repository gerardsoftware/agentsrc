import { rm } from "node:fs/promises";
import path from "node:path";

import { OperationError } from "#errors.ts";
import { describeHarnesses } from "#harness/ids.ts";
import type { SkillAdapter } from "#harness/registry.ts";
import { createLinkedSkills, writeSkillDirectory } from "#harness/skill-dirs.ts";
import { readsCanonicalSkills } from "#harness/universal.ts";
import { displaySource } from "#ledger.ts";
import type { Change } from "#ledger.ts";
import { collectSkillFiles, isInside } from "#lock/hash.ts";
import type { SkillFile } from "#lock/hash.ts";
import { hashLockedFiles, removeLockedSkill, setLockedSkill } from "#lock/skills-lock.ts";
import type { LockedSkill, LockedSkillFields, SkillsLock } from "#lock/skills-lock.ts";
import { skillsDir } from "#scope.ts";
import type { Scope } from "#scope.ts";
import { discoverSkills, filterSkills, renameSkillFiles } from "#skills/discover.ts";
import type { DiscoveredSkill } from "#skills/discover.ts";
import { getCheckoutCommit } from "#skills/fetch.ts";
import type { FetchedSource, SourceCache } from "#skills/fetch.ts";
import { getCanonicalDir, getSkillPaths, getSkillSourceDir } from "#skills/plan.ts";
import type { DeclaredSkill, SkillAction, SkillPlan } from "#skills/plan.ts";
import { compareProject } from "#skills/project-check.ts";
import type { CheckResult } from "#skills/project-check.ts";
import { getLockSource, getLockSourceType, getLockSourceUrl, isCommitSha } from "#skills/source.ts";
import { Ui } from "#ui.ts";

const CanonicalLinks = createLinkedSkills(skillsDir);

class MissingSkillError extends OperationError {
  override name = "MissingSkillError";
}

/** An install or a restore whose content has been fetched, but not yet written. */
export interface PreparedSkill {
  action: Extract<SkillAction, { kind: "install" | "restore" }>;
  files: Array<SkillFile>;
  /** The lock entry that the install records. */
  fields: LockedSkillFields;
}

/** The lock entry that an install or a restore is checked against, if any. */
export function getPinnedEntry(prepared: PreparedSkill): LockedSkill | undefined {
  const { action } = prepared;

  return action.kind === "restore" ? action.locked : action.previous;
}

/**
 * Fetches every source that an install or a restore needs, finds each skill in it, and reads the
 * files that the install will write. Nothing is written to the scope.
 */
export async function prepareSkills(
  lock: SkillsLock,
  actions: Array<SkillAction>,
  cache: SourceCache,
  updates?: { names: ReadonlySet<string>; skipMissing: boolean }
) {
  const pending = actions.flatMap((action) =>
    action.kind === "install" || action.kind === "restore" ? [action] : []
  );

  const results = await Promise.all(
    pending.map(async (action): Promise<PreparedSkill | { missing: string } | undefined> => {
      const { skill } = action;
      const latest = updates?.names.has(skill.name) && hasCommitPin(skill);
      const ref = action.kind === "restore" ? action.locked.ref : skill.source.ref;

      if (
        updates &&
        canSkipUpdate(action) &&
        (await checkGitHub(lock, skill, cache, "update")) === "current"
      ) {
        return;
      }

      const fetched = await cache.fetch(skill.source, latest ? undefined : ref);
      const lockedPath = action.kind === "restore" ? action.locked.skillPath : undefined;

      try {
        const { fields, files } = await readSkill(lock, skill, fetched, lockedPath);

        if (
          latest &&
          action.kind === "install" &&
          (action.reason !== "update" || action.previous?.hash !== fields.hash)
        ) {
          fields.ref = await getCheckoutCommit(fetched.root);
        }

        return { action, fields, files };
      } catch (error) {
        if (latest && updates?.skipMissing && error instanceof MissingSkillError) {
          return { missing: skill.name };
        }

        throw error;
      }
    })
  );

  return {
    prepared: results.filter((result) => result !== undefined && "action" in result),
    missing: results.flatMap((result) =>
      result !== undefined && "missing" in result ? [result.missing] : []
    ),
  };
}

/**
 * Writes the canonical copies, makes them available to each harness, removes what is no longer
 * declared, and records the changes in `lock`.
 */
export async function applySkills(
  scope: Scope,
  plan: SkillPlan,
  prepared: Array<PreparedSkill>,
  options: { now: Date; isUnchanged: (prepared: PreparedSkill) => boolean }
) {
  const previousDirs = (name: string) => plan.previousSources.get(name)?.map(({ dir }) => dir);
  const removed = plan.actions.flatMap((action) => (action.kind === "remove" ? [action] : []));
  await Promise.all(
    removed.map((action) => removeSkill(scope, plan.lock, action, previousDirs(action.name)))
  );

  const changed = prepared.filter((item) => !options.isUnchanged(item));
  const changedNames = new Set(changed.map((item) => item.action.skill.name));
  const installs = changed.filter((item) => item.action.skill.sourcePaths === undefined);
  await Promise.all(
    installs.map((item) => writeCanonical(scope, item.action.skill.name, item.files))
  );

  // Entries are recorded in plan order: the global lock keeps the order in which they were added.
  for (const item of prepared) {
    const { skill } = item.action;

    if (changed.includes(item)) {
      setLockedSkill(plan.lock, skill.name, item.fields, options.now);
    }
  }

  const declared = new Map(
    plan.actions.flatMap((action) =>
      action.kind === "remove" ? [] : [[action.skill.name, action.skill] as const]
    )
  );

  const canonicalLinks = new Map(
    [...plan.canonicalLinks].filter(
      ([name]) => changedNames.has(name) || plan.canonicalRepairs.has(name)
    )
  );

  await Promise.all(
    [...canonicalLinks].map(async ([name, force]) => {
      const skill = declared.get(name);

      if (skill !== undefined) {
        await CanonicalLinks.add(scope, {
          name,
          dir: getSkillSourceDir(scope, skill),
          previousDirs: previousDirs(name),
          copy: skill.entry.copy === true,
          force,
        });
      }
    })
  );

  await Promise.all(
    [...plan.links].map(async ([name, adapters]) => {
      const skill = declared.get(name);

      if (skill !== undefined) {
        await linkSkill(scope, skill, adapters, plan.force, previousDirs(name));
      }
    })
  );

  await Promise.all(
    [...plan.unlinks].map(async ([name, adapters]) => {
      const skill = declared.get(name);
      const source = skill === undefined ? undefined : getSkillSourceDir(scope, skill);
      const previousSources = previousDirs(name);
      await Promise.all(
        adapters.map((adapter) => adapter.skills.remove(scope, name, source, previousSources))
      );
    })
  );

  for (const [name, skill] of declared) {
    const entry = plan.lock.skills[name];

    if (entry === undefined) {
      continue;
    }

    const former = plan.previousSources.get(name) ?? [];

    if (former.length === 0 && skill.sourcePaths === undefined) {
      entry.sourceDirectories = undefined;
      continue;
    }

    const canonical = getCanonicalDir(scope, name);
    const current = getSkillSourceDir(scope, skill);

    const written = new Set(
      (plan.links.get(name) ?? []).flatMap((adapter) =>
        readsCanonicalSkills(adapter, scope)
          ? []
          : [path.join(adapter.skills.directory(scope), name)]
      )
    );

    if (canonicalLinks.has(name) || installs.some((item) => item.action.skill.name === name)) {
      written.add(canonical);
    }

    const retained = new Map(
      former.flatMap(({ dir, paths }) => {
        const protectedPaths = [...paths].filter(
          (target) => !written.has(target) && !skill.sourcePaths?.has(target)
        );

        return protectedPaths.length > 0 || (plan.retainPreviousSources && dir !== current)
          ? [[dir, protectedPaths] as const]
          : [];
      })
    );

    if (skill.sourcePaths !== undefined) {
      retained.set(current, [...(retained.get(current) ?? []), ...skill.sourcePaths]);
    }

    entry.sourceDirectories =
      retained.size === 0
        ? undefined
        : [...retained].map(([dir, protectedPaths]) => ({ dir, protectedPaths }));
  }

  reportSkillChanges(scope, plan, changedNames);
}

/** Removes a managed skill's installations and lock entry. */
async function removeSkill(
  scope: Scope,
  lock: SkillsLock,
  action: Extract<SkillAction, { kind: "remove" }>,
  previousSources: ReadonlyArray<string> | undefined
) {
  const { name, holders, sourcePaths, sourceDir } = action;
  await Promise.all(
    holders.map((adapter) => adapter.skills.remove(scope, name, sourceDir, previousSources))
  );
  const canonical = getCanonicalDir(scope, name);

  if (!sourcePaths.has(canonical)) {
    await (sourceDir === undefined
      ? rm(canonical, { force: true, recursive: true })
      : CanonicalLinks.remove(scope, name, sourceDir, previousSources));
  }

  removeLockedSkill(lock, name);
}

async function linkSkill(
  scope: Scope,
  skill: DeclaredSkill,
  adapters: Array<SkillAdapter>,
  force: boolean,
  previousDirs: ReadonlyArray<string> | undefined
) {
  const installation = {
    copy: skill.entry.copy === true,
    force,
    dir: getSkillSourceDir(scope, skill),
    name: skill.name,
    previousDirs,
  };

  await Promise.all(adapters.map((adapter) => adapter.skills.add(scope, installation)));
}

/**
 * Replaces the canonical copy with `files`. The files were read into memory first, so a local
 * source that is itself the canonical directory is safe.
 */
async function writeCanonical(scope: Scope, name: string, files: Array<SkillFile>) {
  const base = path.resolve(skillsDir(scope));
  const target = path.resolve(getCanonicalDir(scope, name));

  if (target === base || !isInside(base, target)) {
    throw new OperationError(`The skill name ${name} resolves outside ${base}.`);
  }

  await writeSkillDirectory(target, files);
}

/** A matching upstream hash cannot replace missing or modified installed files. */
export function canSkipUpdate(action: PreparedSkill["action"]) {
  return action.kind === "install" && action.reason === "update" && action.state === "ok";
}

export function hasCommitPin({ source }: DeclaredSkill) {
  return (
    (source.type === "git" || source.type === "github" || source.type === "gitlab") &&
    source.ref !== undefined &&
    isCommitSha(source.ref)
  );
}

async function checkGitHub(
  lock: SkillsLock,
  skill: DeclaredSkill,
  cache: SourceCache,
  operation: "check" | "update"
): Promise<CheckResult> {
  const locked = lock.skills[skill.name];

  if (skill.source.type !== "github" || !locked?.skillPath) {
    return "unknown";
  }

  if (lock.kind === "project" && !skill.snapshot) {
    return "unknown";
  }

  if (lock.kind === "global" && (locked.skillPath === "SKILL.md" || !isCommitSha(locked.hash))) {
    return "unknown";
  }

  const ref = hasCommitPin(skill) ? undefined : skill.source.ref;
  const folder = await cache.github(skill.source, ref, locked.skillPath, skill.sourceName);

  if (!folder) {
    return "unknown";
  }

  if (lock.kind === "project" && skill.snapshot) {
    return await compareProject(
      skill.snapshot,
      folder.files,
      operation === "check" ? folder.fetchBlob : undefined
    );
  }

  if (!folder.hash) {
    return "unknown";
  }

  return folder.hash === locked.hash ? "current" : "outdated";
}

export async function checkUpstream(lock: SkillsLock, skill: DeclaredSkill, cache: SourceCache) {
  const result = await checkGitHub(lock, skill, cache, "check");

  if (result !== "unknown") {
    return result === "outdated";
  }

  const ref = hasCommitPin(skill) ? undefined : skill.source.ref;
  const fetched = await cache.fetch(skill.source, ref);
  const { fields } = await readSkill(lock, skill, fetched, undefined);

  return fields.hash !== lock.skills[skill.name]?.hash;
}

async function readSkill(
  lock: SkillsLock,
  skill: DeclaredSkill,
  fetched: FetchedSource,
  lockedPath: string | undefined
) {
  const found = await findSkill(fetched, skill, lockedPath);

  if (skill.sourcePaths !== undefined && path.relative(fetched.root, found.dir) !== "") {
    throw new OperationError(
      `${skill.name} needs a matching SKILL.md in ${displaySource(fetched.root)}.`
    );
  }

  const isRenamed = skill.sourceName !== skill.name;
  const sourceFiles = await collectSkillFiles(found.dir);

  const files =
    isRenamed && skill.sourcePaths === undefined
      ? renameSkillFiles(sourceFiles, skill.name)
      : sourceFiles;

  // The local lock hashes a renamed skill as installed; the global lock hashes it as its source has it.
  const hashedFiles = lock.kind === "global" ? sourceFiles : files;
  const sourceType = getLockSourceType(skill.source);

  const fields: LockedSkillFields = {
    hash: hashLockedFiles(lock.kind, sourceType, hashedFiles),
    installMode: skill.entry.copy === true ? "copy" : undefined,
    pluginName: lock.kind === "global" ? found.pluginName : undefined,
    ref: skill.source.ref,
    skillName: isRenamed ? found.name : undefined,
    skillPath: sourceType === "local" ? undefined : getSkillPath(fetched.root, found.dir),
    source: getLockSource(skill.source),
    sourceType,
    sourceUrl: getLockSourceUrl(skill.source, lock.kind),
  };

  return { fields, files };
}

/** Finds the skill in a fetched source. A restore looks first where the lock says it was. */
async function findSkill(
  fetched: FetchedSource,
  skill: DeclaredSkill,
  lockedPath: string | undefined
) {
  const requested = [skill.sourceName];
  const lockedDir = lockedPath === undefined ? undefined : path.posix.dirname(lockedPath);

  const atLockedPath =
    lockedDir === undefined || lockedDir === "."
      ? []
      : await discoverSkills(fetched.root, { requested, subpath: lockedDir }).catch(
          (): Array<DiscoveredSkill> => []
        );

  const [pinned] = filterSkills(atLockedPath, requested);

  if (pinned !== undefined) {
    return pinned;
  }

  const found = await discoverSkills(fetched.root, { requested, subpath: skill.source.subpath });
  const [match] = filterSkills(found, requested);

  if (match !== undefined) {
    return match;
  }

  const names = found.map((item) => item.name).join(", ") || "none";

  throw new MissingSkillError(
    `${skill.entry.source} has no skill named ${skill.sourceName}, which the manifest declares as ${skill.name}. Skills found: ${names}.`
  );
}

/** The skill's `SKILL.md` relative to the source root, with `/` separators. */
function getSkillPath(root: string, dir: string) {
  const folder = path.relative(root, dir).split(path.sep).join("/");

  return folder === "" ? "SKILL.md" : `${folder}/SKILL.md`;
}

export function reportSkillChanges(
  scope: Scope,
  plan: SkillPlan,
  changed?: Set<string>,
  planned?: boolean
) {
  for (const action of plan.actions) {
    if (action.kind === "remove") {
      const paths = getSkillPaths(scope, action.name, action.holders).filter(
        (target) => !action.sourcePaths.has(target)
      );

      Ui.change({
        action: "remove",
        kind: "skill",
        name: action.name,
        detail: action.source ? displaySource(action.source) : undefined,
        targets: paths,
        planned,
        harnesses: action.agents.map((adapter) => adapter.id),
      });
      continue;
    }

    const { skill } = action;
    const writesContent = action.kind !== "keep" && (changed?.has(skill.name) ?? true);
    // An action other than `keep` relinks every target, so only the repaired ones are news.
    const linked = plan.repairs.get(skill.name) ?? [];
    const unlinked = plan.unlinks.get(skill.name) ?? [];

    if (
      !writesContent &&
      !plan.canonicalRepairs.has(skill.name) &&
      linked.length === 0 &&
      unlinked.length === 0
    ) {
      continue;
    }

    const verb = skillVerb(action, writesContent);
    const targets = writesContent ? skill.targets : linked;
    const source = displaySource(skill.entry.source);

    const unlinkedIds = unlinked.map((adapter) => adapter.id);

    Ui.change({
      action: verb,
      kind: "skill",
      name: skill.name,
      detail: source,
      fields: unlinked.length > 0 ? [["Unlinked", describeHarnesses(unlinkedIds)]] : undefined,
      targets: getSkillPaths(scope, skill.name, [...targets, ...unlinked]),
      planned,
      harnesses: targets.map((adapter) => adapter.id),
    });
  }
}

function skillVerb(
  action: Exclude<SkillAction, { kind: "remove" }>,
  writesContent: boolean
): Change["action"] {
  if (!writesContent || action.kind === "keep") {
    return "change";
  }

  if (action.kind === "restore") {
    return "restore";
  }

  if (action.previous === undefined) {
    return "add";
  }

  return action.reason === "forced" ? "reinstall" : "update";
}

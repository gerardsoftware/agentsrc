import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

import { OperationError } from "#errors.ts";
import { AllSkillAdapters, selectSkillAdapters } from "#harness/registry.ts";
import type { SkillAdapter } from "#harness/registry.ts";
import { isManagedSkillTarget, isOwnedSkill } from "#harness/skill-dirs.ts";
import { readsCanonicalSkills } from "#harness/universal.ts";
import { findForeignExclusions } from "#local/git.ts";
import {
  collectSkillFiles,
  computeLegacySkillFolderHash,
  computeSkillFolderHash,
} from "#lock/hash.ts";
import type { SkillFile } from "#lock/hash.ts";
import { hashLockedFiles, readSkillsLock } from "#lock/skills-lock.ts";
import type { LockedSkill, SkillsLock } from "#lock/skills-lock.ts";
import type { ManifestLocation } from "#manifest/load.ts";
import type { SkillEntry } from "#manifest/schema.ts";
import { hasEntry, skillsDir } from "#scope.ts";
import type { Scope } from "#scope.ts";
import {
  assertSkillName,
  normalizeSkillName,
  renameSkillFiles,
  sanitizeName,
} from "#skills/discover.ts";
import { fingerprintProject } from "#skills/project-check.ts";
import type { ProjectSnapshot } from "#skills/project-check.ts";
import { getLockSource, getLockSourceType, parseSource, sanitizeSubpath } from "#skills/source.ts";
import type { ParsedSource } from "#skills/source.ts";
import { Ui } from "#ui.ts";
import { assertOwnNames } from "#workspace.ts";
import type { Workspace } from "#workspace.ts";

/** A skill that the resolved manifest declares. */
export interface DeclaredSkill {
  /** Verified canonical project files, hashed for this action only. */
  snapshot?: ProjectSnapshot;
  /** The installed name: the manifest key. */
  name: string;
  entry: SkillEntry;
  declaredIn: ManifestLocation;
  /** The source with the entry's `ref` and `path` applied. */
  source: ParsedSource;
  /** The skill's name in the source. It differs from `name` when the key renames the skill. */
  sourceName: string;
  /** The local source is already at an installation path. */
  sourcePaths: ReadonlySet<string> | undefined;
  /** The harnesses to install into in this run. */
  targets: Array<SkillAdapter>;
  /** The harnesses that the manifest selects, before `--agent` limits the run. */
  declaredTargets: Array<SkillAdapter>;
}

/** How the installed copy of a skill compares with its lock entry. */
export type InstalledState = "ok" | "modified" | "missing";

export type InstallReason = "new" | "changed" | "forced" | "update";

interface InstalledSource {
  dir: string;
  paths: ReadonlySet<string>;
}

export type SkillAction =
  /** Installed and unchanged. Harnesses that lack it get it. */
  | { kind: "keep"; skill: DeclaredSkill; locked: LockedSkill }
  /** Fetched at the entry's `ref` and installed. */
  | {
      kind: "install";
      skill: DeclaredSkill;
      reason: InstallReason;
      previous: LockedSkill | undefined;
      state: InstalledState;
    }
  /** Fetched again as the lock pins it, because the installed copy is missing or was edited. */
  | { kind: "restore"; skill: DeclaredSkill; locked: LockedSkill; state: "missing" | "modified" }
  /** Managed, but no longer declared. */
  | {
      kind: "remove";
      name: string;
      sourcePaths: ReadonlySet<string>;
      holders: Array<SkillAdapter>;
      /** The holders a person reads the skill in: every own copy, and a shared one when targeted. */
      agents: Array<SkillAdapter>;
      source?: string;
      sourceDir?: string;
    };

export interface SkillPlan {
  actions: Array<SkillAction>;
  force: boolean;
  /** Per skill: harnesses to make the skill available in. */
  links: Map<string, Array<SkillAdapter>>;
  /** Shared directory links or copies to create from a source in a harness directory. */
  canonicalLinks: Map<string, boolean>;
  /** Shared installations that need a repair even when the source content is current. */
  canonicalRepairs: Set<string>;
  /** Earlier source directories whose generated links and copies are still owned. */
  previousSources: ReadonlyMap<string, Array<InstalledSource>>;
  retainPreviousSources: boolean;
  /** Per skill: the harnesses in `links` whose copy or link is missing or differs from the lock. */
  repairs: Map<string, Array<SkillAdapter>>;
  /** Per skill: harnesses that are no longer targets but still have the managed skill. */
  unlinks: Map<string, Array<SkillAdapter>>;
  lock: SkillsLock;
  /** Why a frozen run must fail. Empty when the manifest and the locks agree. */
  problems: Array<string>;
  /** True when at least one skill has no harness to install into. */
  hasNoHarness: boolean;
  /** Skills whose `agents` leave out a universal harness that still sees them. */
  universalLeaks: Array<{ name: string; harnesses: Array<string> }>;
}

/** The skills the resolved manifest declares, with their sources parsed and their harnesses chosen. */
export function declareSkills(
  workspace: Workspace,
  skipped?: ReadonlySet<string>
): Array<DeclaredSkill> {
  const { flags, manifest } = workspace;

  return Object.entries(manifest.skills)
    .filter(([name]) => !skipped?.has(name))
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, declared]) => {
      assertSkillName(name, "The skill name");
      const { entry } = declared;
      const parsed = resolveEntrySource(entry, workspace.scope);

      const original = getInstalledSource(workspace.scope, name, parsed.type, parsed.url);
      const source = original === undefined ? parsed : { ...parsed, url: original.dir };

      const sourceName =
        entry.skill ?? parseSource(entry.source, { cwd: workspace.scope.root }).skillFilter ?? name;

      return {
        declaredIn: declared.declaredIn,
        declaredTargets: selectSkillAdapters({
          entry: entry.agents,
          flag: undefined,
          manifest: manifest.agents,
        }),
        entry,
        sourcePaths: original?.paths,
        name,
        source,
        sourceName,
        targets: selectSkillAdapters({
          entry: entry.agents,
          flag: flags.agents,
          manifest: manifest.agents,
        }),
      };
    });
}

/**
 * Compares the declared skills with the locks and the disk. `refresh` names the skills whose `ref`
 * is resolved again, as `update` does.
 */
export async function planSkills(
  workspace: Workspace,
  declared: Array<DeclaredSkill>,
  options: { force: boolean; refresh: Set<string>; skipped?: ReadonlySet<string> }
): Promise<SkillPlan> {
  assertOwnNames(workspace, "skills");
  const { scope } = workspace;
  await assertSharedPathsFree(scope, declared);
  const lock = await loadSkillsLock(scope);
  const managed = new Set(workspace.lock.skills);

  for (const name of managed) {
    assertSkillName(name, "The managed skill name");
  }

  const previousSources = new Map(
    [...new Set([...managed, ...declared.map((skill) => skill.name)])].flatMap((name) => {
      const sources = getLockedSourceTargets(scope, name, lock.skills[name]);

      return sources.length === 0 ? [] : [[name, sources] as const];
    })
  );

  if (!options.force) {
    assertSkillTargetsFree(workspace, declared, lock, previousSources, managed);
  }

  const declaredNames = new Set(declared.map((skill) => skill.name));
  const problems = getLockProblems(workspace, lock, declared);

  const actions = await Promise.all(
    declared.map((skill) => planSkill(workspace, lock, skill, options))
  );

  for (const action of actions) {
    if (action.kind === "restore" && action.state === "modified") {
      problems.push(`${action.skill.name} was modified: its files do not match ${lock.file}.`);
    }
  }

  const removed = [...managed]
    .filter((name) => !declaredNames.has(name) && !options.skipped?.has(name))
    .toSorted();

  problems.push(...removed.map((name) => `${name} is in agents.lock but not in the manifest.`));

  const targets = getManifestTargets(workspace);

  const removals = await Promise.all(
    removed.map(async (name): Promise<SkillAction> => {
      const locked = lock.skills[name];
      const sources = previousSources.get(name) ?? [];
      const sourceDir = sources.find(({ dir }) => dir === locked?.source)?.dir;
      const paths = new Set(sources.flatMap((source) => [...source.paths]));

      const holders = await ownedHolders(
        scope,
        name,
        AllSkillAdapters,
        sourceDir,
        paths,
        sources.map(({ dir }) => dir)
      );

      // A universal harness holds every skill in `.agents/skills`, targeted or not.
      const agents = holders.filter(
        (adapter) => !readsCanonicalSkills(adapter, scope) || targets.includes(adapter)
      );

      return {
        kind: "remove",
        name,
        sourcePaths: paths,
        holders,
        agents,
        source: locked?.source,
        sourceDir,
      };
    })
  );

  actions.push(...removals);

  const { canonicalLinks, canonicalRepairs, links, repairs } = await planLinks(
    scope,
    lock,
    actions,
    managed,
    previousSources,
    options.force
  );

  const unlinks = await planUnlinks(
    workspace,
    declared.filter((skill) => managed.has(skill.name)),
    previousSources
  );

  problems.push(
    ...actions.flatMap((action) =>
      action.kind === "keep"
        ? []
        : [`${action.kind === "remove" ? action.name : action.skill.name} needs ${action.kind}.`]
    ),
    ...[...links.keys()].map((name) => `${name} needs a harness copy or link.`),
    ...[...canonicalLinks.keys()].map((name) => `${name} needs a shared copy or link.`),
    ...[...unlinks.keys()].map((name) => `${name} must be removed from a dropped harness.`)
  );

  return {
    actions,
    canonicalLinks,
    canonicalRepairs,
    force: options.force,
    hasNoHarness: declared.some((skill) => skill.targets.length === 0),
    links,
    lock,
    previousSources,
    problems,
    repairs,
    retainPreviousSources: workspace.flags.agents !== undefined,
    universalLeaks: findUniversalLeaks(workspace, declared),
    unlinks,
  };
}

function assertSkillTargetsFree(
  workspace: Workspace,
  declared: Array<DeclaredSkill>,
  lock: SkillsLock,
  previousSources: ReadonlyMap<string, Array<InstalledSource>>,
  managed: ReadonlySet<string>
) {
  const { scope } = workspace;

  for (const skill of declared) {
    const { name } = skill;

    // A dry run keeps the files of a name that the other layer gave up earlier in this command.
    if (workspace.released?.skills.has(name) === true) {
      continue;
    }

    const locked = lock.skills[name];
    const sources = previousSources.get(name) ?? [];
    const targets = getSkillPaths(scope, name, skill.targets);

    const overwritesSource = targets.some(
      (target) =>
        sources.some((source) => source.paths.has(target)) &&
        !skill.sourcePaths?.has(target) &&
        hasEntry(target)
    );

    if (overwritesSource) {
      throw new OperationError(
        `${name} uses an existing skill directory as its source. Use --force to replace it, or rename the new skill.`
      );
    }

    if (
      managed.has(name) ||
      (skill.sourcePaths !== undefined &&
        (locked === undefined || locked.source === skill.source.url))
    ) {
      continue;
    }

    if (locked !== undefined || targets.some(hasEntry)) {
      throw new OperationError(
        `${name} is an untracked skill. Use --force to take it over, or rename it.`
      );
    }
  }
}

async function planSkill(
  { scope, flags }: Workspace,
  lock: SkillsLock,
  skill: DeclaredSkill,
  options: { force: boolean; refresh: Set<string> }
): Promise<SkillAction> {
  const installed = await inspectDirectory(getSkillSourceDir(scope, skill), lock, skill);
  const action = chooseAction(skill, lock.skills[skill.name], installed.state, options);

  // Only unchanged declarations can use the pre-install files for an upstream check.
  if (
    !flags.frozen &&
    scope.kind === "project" &&
    skill.source.type === "github" &&
    lock.skills[skill.name]?.skillPath &&
    installed.state === "ok" &&
    (action.kind === "keep" || (action.kind === "install" && action.reason === "update"))
  ) {
    const snapshot = fingerprintProject(installed.files, skill.name, skill.sourceName);

    return { ...action, skill: { ...skill, snapshot } };
  }

  return action;
}

async function getDirectoryState(
  dir: string,
  lock: SkillsLock,
  skill: DeclaredSkill
): Promise<InstalledState> {
  const installed = await inspectDirectory(dir, lock, skill);

  return installed.state;
}

async function inspectDirectory(
  dir: string,
  lock: SkillsLock,
  skill: DeclaredSkill
): Promise<{ state: "ok"; files: Array<SkillFile> } | { state: "modified" | "missing" }> {
  const { name } = skill;
  const locked = lock.skills[name];

  if (!existsSync(path.join(dir, "SKILL.md"))) {
    return { state: "missing" };
  }

  // An entry without a hash cannot be checked, so its files are not trusted.
  if (locked === undefined || locked.hash === "") {
    return { state: "modified" };
  }

  try {
    const files = await collectSkillFiles(dir);

    // The global lock hashes a renamed skill with its source name, so the rename is undone first.
    const isRenamedGlobal =
      skill.sourcePaths === undefined && lock.kind === "global" && locked.skillName !== undefined;

    const hashed = isRenamedGlobal ? renameSkillFiles(files, locked.skillName ?? name) : files;

    return hashLockedFiles(lock.kind, locked.sourceType, hashed) === locked.hash
      ? { state: "ok", files }
      : { state: "modified" };
  } catch {
    return { state: "modified" };
  }
}

/** Content status across the canonical directory and the selected harnesses. */
export async function getSkillState(scope: Scope, lock: SkillsLock, skill: DeclaredSkill) {
  const paths = new Set([
    ...getSkillPaths(scope, skill.name, skill.targets),
    getSkillSourceDir(scope, skill),
  ]);

  const states = await Promise.all([...paths].map((dir) => getDirectoryState(dir, lock, skill)));

  if (states.includes("missing")) {
    return "missing";
  }

  return states.includes("modified") ? "modified" : "ok";
}

/** The canonical copy of a skill, then its copy or link in each harness with its own directory. */
export function getSkillPaths(scope: Scope, name: string, adapters: Array<SkillAdapter>) {
  const linked = adapters.filter((adapter) => !readsCanonicalSkills(adapter, scope));
  const dirs = new Set(linked.map((adapter) => path.join(adapter.skills.directory(scope), name)));

  return [getCanonicalDir(scope, name), ...dirs];
}

/**
 * Fails when the local manifest of another worktree keeps the path of a shared skill out of Git.
 * Every worktree reads the same `info/exclude`, so the shared skill would never be published.
 */
async function assertSharedPathsFree(scope: Scope, declared: Array<DeclaredSkill>) {
  if (scope.local || scope.kind !== "project") {
    return;
  }

  const files = declared.flatMap((skill) =>
    getSkillPaths(scope, skill.name, [...skill.targets, ...skill.declaredTargets])
  );

  const [first] = await findForeignExclusions(scope.root, files);

  if (first !== undefined) {
    throw new OperationError(
      `Git ignores ${first.file}, because the local manifest of the project ${first.owner} keeps it private, and every project and worktree shares info/exclude. Remove the skill there with \`arc skills remove --local\`, or rename the shared skill.`
    );
  }
}

/** The canonical copy of a skill: `.agents/skills/<name>`. */
export function getCanonicalDir(scope: Scope, name: string) {
  assertSkillName(name, "The skill name");

  return path.join(skillsDir(scope), name);
}

export function getSkillSourceDir(scope: Scope, skill: DeclaredSkill) {
  return skill.sourcePaths === undefined ? getCanonicalDir(scope, skill.name) : skill.source.url;
}

function getLockedSourceTargets(scope: Scope, name: string, locked: LockedSkill | undefined) {
  if (locked === undefined) {
    return [];
  }

  const current = getInstalledSource(scope, name, locked.sourceType, locked.source);

  const sources = new Map(
    (locked.sourceDirectories ?? []).map(({ dir, protectedPaths }) => [
      dir,
      new Set(protectedPaths),
    ])
  );

  if (current !== undefined) {
    sources.set(locked.source, new Set([...(sources.get(locked.source) ?? []), ...current.paths]));
  }

  return [...sources].map(([dir, paths]) => ({ dir, paths }));
}

/** Keep each directory needed to reach the original files, including links from older installs. */
function getInstalledSource(
  scope: Scope,
  name: string,
  type: string,
  source: string
): InstalledSource | undefined {
  if (type !== "local") {
    return;
  }

  const locations = new Set<string>();
  let current = resolveSkillLocation(source);

  for (;;) {
    if (locations.has(current)) {
      throw new OperationError(`The skill source ${source} has a circular directory link.`);
    }

    locations.add(current);
    const stats = lstatSync(current, { throwIfNoEntry: false });

    if (stats?.isSymbolicLink() !== true) {
      break;
    }

    current = resolveSkillLocation(path.resolve(path.dirname(current), readlinkSync(current)));
  }

  const targets = getSkillPaths(scope, name, AllSkillAdapters).filter((target) => {
    const location = resolveSkillLocation(target);

    return [...locations].some((item) => path.relative(item, location) === "");
  });

  const dir = targets.find((target) => path.relative(target, source) === "") ?? targets[0];

  // Keep the lock and generated links usable if a source alias outside the targets is removed.
  return dir === undefined ? undefined : { dir, paths: new Set(targets) };
}

function resolveSkillLocation(dir: string) {
  const parent = path.dirname(dir);

  try {
    return path.join(realpathSync(parent), path.basename(dir));
  } catch {
    return dir;
  }
}

/**
 * Reads the skills lock. A version 1 local lock is migrated without network access, as skills.sh
 * does: an installed skill that still matches its version 1 hash gets a new hash, any other entry
 * an empty one.
 */
export async function loadSkillsLock(scope: Scope) {
  const lock = await readSkillsLock(scope);

  if (lock.kind !== "project" || lock.version !== 1) {
    return lock;
  }

  const migrated = await Promise.all(
    Object.entries(lock.skills).map(async ([name, entry]) => {
      const dir = path.join(skillsDir(scope), sanitizeName(name));
      const hash = await migrateHash(dir, entry.hash);

      return [name, { ...entry, hash }] as const;
    })
  );

  return { ...lock, skills: Object.fromEntries(migrated) };
}

/** The lock fields that the manifest decides, which a lock entry must match to be current. */
export function isLockCurrent(skill: DeclaredSkill, locked: LockedSkill) {
  const isRenamed = skill.sourceName !== skill.name;

  const isSameName = isRenamed
    ? locked.skillName !== undefined &&
      normalizeSkillName(locked.skillName) === normalizeSkillName(skill.sourceName)
    : locked.skillName === undefined;

  const subpath = skill.source.subpath?.replaceAll("\\", "/").replace(/\/+$/u, "");
  const folder = path.posix.dirname(locked.skillPath ?? "SKILL.md");
  const isInPath = subpath === undefined || folder === subpath || folder.startsWith(`${subpath}/`);

  return (
    locked.source === getLockSource(skill.source) &&
    locked.sourceType === getLockSourceType(skill.source) &&
    locked.ref === skill.source.ref &&
    locked.installMode === (skill.entry.copy === true ? "copy" : undefined) &&
    isSameName &&
    isInPath
  );
}

function chooseAction(
  skill: DeclaredSkill,
  locked: LockedSkill | undefined,
  state: InstalledState,
  options: { force: boolean; refresh: Set<string> }
): SkillAction {
  if (locked === undefined) {
    return { kind: "install", previous: undefined, reason: "new", skill, state };
  }

  if (!isLockCurrent(skill, locked)) {
    return { kind: "install", previous: locked, reason: "changed", skill, state };
  }

  if (
    options.refresh.has(skill.name) ||
    (skill.sourcePaths !== undefined && state === "modified")
  ) {
    return { kind: "install", previous: locked, reason: "update", skill, state };
  }

  if (options.force) {
    return { kind: "install", previous: locked, reason: "forced", skill, state };
  }

  if (state !== "ok") {
    return { kind: "restore", locked, skill, state };
  }

  return { kind: "keep", locked, skill };
}

/** Problems that a frozen run reports before it looks at any installed file. */
function getLockProblems(workspace: Workspace, lock: SkillsLock, declared: Array<DeclaredSkill>) {
  if (declared.length === 0 && workspace.lock.skills.length === 0) {
    return [];
  }

  const managed = new Set(workspace.lock.skills);

  const missingLocks = [
    ...(workspace.hasLock ? [] : ["agents.lock is missing."]),
    ...(lock.exists ? [] : [`${lock.file} is missing.`]),
  ];

  return [
    ...missingLocks,
    ...declared.flatMap((skill) => {
      const locked = lock.skills[skill.name];

      if (locked === undefined) {
        return [`${skill.name} is not in ${lock.file}.`];
      }

      if (!isLockCurrent(skill, locked)) {
        return [`${skill.name} in the manifest does not match its entry in ${lock.file}.`];
      }

      return managed.has(skill.name) ? [] : [`${skill.name} is not in agents.lock.`];
    }),
  ];
}

async function planLinks(
  scope: Scope,
  lock: SkillsLock,
  actions: Array<SkillAction>,
  managed: ReadonlySet<string>,
  previousSources: ReadonlyMap<string, Array<InstalledSource>>,
  force: boolean
) {
  const canonicalLinks = new Map<string, boolean>();
  const canonicalRepairs = new Set<string>();

  const pairs = await Promise.all(
    actions.map(async (action) => {
      if (action.kind === "remove") {
        return [];
      }

      const { skill } = action;
      const { name } = skill;
      const canonical = getCanonicalDir(scope, name);
      const source = getSkillSourceDir(scope, skill);
      const previousDirs = previousSources.get(name)?.map(({ dir }) => dir);
      const locked = action.kind === "install" ? action.previous : action.locked;
      const pendingWrite = action.kind !== "keep";

      if (skill.sourcePaths !== undefined && !skill.sourcePaths.has(canonical)) {
        const wasManagedCopy =
          managed.has(name) && locked !== undefined && !previousDirs?.includes(locked.source);

        const replaceCanonical = force || wasManagedCopy;
        const state = await getLinkState(canonical, replaceCanonical);

        if (pendingWrite || state !== "ok") {
          canonicalLinks.set(name, replaceCanonical);
        }

        if (state !== "ok") {
          canonicalRepairs.add(name);
        }
      }

      const targets = skill.targets.filter((adapter) => {
        const target = path.join(adapter.skills.directory(scope), name);

        return (
          skill.sourcePaths === undefined ||
          (!readsCanonicalSkills(adapter, scope) && !skill.sourcePaths.has(target))
        );
      });

      const found = await Promise.all(
        targets.map((adapter) =>
          getLinkState(path.join(adapter.skills.directory(scope), name), force)
        )
      );

      const links = targets.filter((_, index) => pendingWrite || found[index] !== "ok");
      const repairs = targets.filter((_, index) => found[index] !== "ok");

      return links.length > 0 ? [[name, { links, repairs }] as const] : [];

      async function getLinkState(target: string, replace: boolean) {
        if (!hasEntry(target)) {
          return "missing";
        }

        if (!replace && !(await isOwnedSkill(target, source))) {
          if (!(await isManagedSkillTarget(target, source, canonical, previousDirs))) {
            throw new OperationError(
              `Cannot replace unmanaged skill ${target}. Use --force to take it over.`
            );
          }

          // Even matching files must move to the current source before its predecessor is forgotten.
          return "modified";
        }

        return await getDirectoryState(target, lock, skill);
      }
    })
  );

  const planned = pairs.flat();

  return {
    canonicalLinks,
    canonicalRepairs,
    links: new Map(planned.map(([name, { links }]) => [name, links])),
    repairs: new Map(planned.map(([name, { repairs }]) => [name, repairs])),
  };
}

/**
 * Harnesses that hold a managed skill but are no longer its targets. Every adapter is asked, not
 * only the targets. `--agent` limits the run, so only the harnesses it names are changed.
 */
async function planUnlinks(
  workspace: Workspace,
  managed: Array<DeclaredSkill>,
  previousSources: ReadonlyMap<string, Array<InstalledSource>>
) {
  const flag = workspace.flags.agents;

  const candidates = AllSkillAdapters.filter(
    (adapter) =>
      !readsCanonicalSkills(adapter, workspace.scope) &&
      (flag === undefined || flag.includes(adapter.id))
  );

  const pairs = await Promise.all(
    managed.map(async (skill) => {
      const sources = previousSources.get(skill.name) ?? [];

      const dropped = candidates.filter(
        (adapter) => !skill.declaredTargets.includes(adapter) && !skill.targets.includes(adapter)
      );

      const protectedPaths = new Set([
        ...(skill.sourcePaths ?? []),
        ...sources.flatMap((source) => [...source.paths]),
      ]);

      const holders = await ownedHolders(
        workspace.scope,
        skill.name,
        dropped,
        getSkillSourceDir(workspace.scope, skill),
        protectedPaths,
        sources.map(({ dir }) => dir)
      );

      return holders.length > 0 ? [[skill.name, holders] as const] : [];
    })
  );

  return new Map(pairs.flat());
}

async function ownedHolders(
  scope: Scope,
  name: string,
  adapters: Array<SkillAdapter>,
  source?: string,
  sourcePaths?: ReadonlySet<string>,
  previousSources?: ReadonlyArray<string>
) {
  const canonical = getCanonicalDir(scope, name);

  const owned = await Promise.all(
    adapters.map(async (adapter) => {
      const found = await adapter.skills.find(scope, name);

      if (found === undefined || sourcePaths?.has(found.dir)) {
        return false;
      }

      if (await isManagedSkillTarget(found.dir, source ?? canonical, canonical, previousSources)) {
        return true;
      }

      if (found.dir === canonical) {
        return false;
      }

      Ui.warn(`Leaving unmanaged skill ${found.dir} in place.`);

      return false;
    })
  );

  return adapters.filter((_, index) => owned[index]);
}

function getManifestTargets(workspace: Workspace) {
  return selectSkillAdapters({
    entry: undefined,
    flag: workspace.flags.agents,
    manifest: workspace.manifest.agents,
  });
}

/** A universal harness reads `.agents/skills`, so a skill's `agents` cannot hide the skill from it. */
function findUniversalLeaks(workspace: Workspace, declared: Array<DeclaredSkill>) {
  const manifestTargets = getManifestTargets(workspace);

  const universal = manifestTargets.filter((adapter) =>
    readsCanonicalSkills(adapter, workspace.scope)
  );

  return declared.flatMap((skill) => {
    const { agents } = skill.entry;

    if (agents === undefined) {
      return [];
    }

    const harnesses = universal
      .filter((adapter) => !agents.includes(adapter.id))
      .map((adapter) => adapter.id);

    return harnesses.length > 0 ? [{ harnesses, name: skill.name }] : [];
  });
}

function resolveEntrySource(entry: SkillEntry, scope: Scope): ParsedSource {
  const parsed = parseSource(entry.source, { cwd: scope.root });
  const ref = entry.ref ?? parsed.ref;
  const subpath = entry.path === undefined ? parsed.subpath : sanitizeSubpath(entry.path);

  // A local source records its own directory, so a path inside it becomes part of the source.
  if (parsed.type === "local") {
    const url = subpath === undefined ? parsed.url : path.join(parsed.url, subpath);

    return { type: "local", url };
  }

  // A skill named in the source string is the entry's `sourceName`, not part of the source.
  const resolved: ParsedSource = { type: parsed.type, url: parsed.url };

  if (ref !== undefined) {
    resolved.ref = ref;
  }

  if (subpath !== undefined) {
    resolved.subpath = subpath;
  }

  return resolved;
}

async function migrateHash(dir: string, legacyHash: string) {
  if (legacyHash === "" || !existsSync(path.join(dir, "SKILL.md"))) {
    return "";
  }

  try {
    const isUnchanged = (await computeLegacySkillFolderHash(dir)) === legacyHash;

    return isUnchanged ? await computeSkillFolderHash(dir) : "";
  } catch {
    return "";
  }
}

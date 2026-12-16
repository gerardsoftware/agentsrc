import { realpath } from "node:fs/promises";
import path from "node:path";

import { OperationError, UsageError } from "#errors.ts";
import { AllAdapters, AllSkillAdapters, hasSkills } from "#harness/registry.ts";
import { listSkillDirs } from "#harness/skill-dirs.ts";
import { readsCanonicalSkills } from "#harness/universal.ts";
import { resolveIfPresent } from "#local/git.ts";
import { readSkillsLock } from "#lock/skills-lock.ts";
import type { LockedSkill } from "#lock/skills-lock.ts";
import type { McpEntry, SkillEntry } from "#manifest/schema.ts";
import { createServer } from "#mcp/entry.ts";
import { manifestPath, skillsDir } from "#scope.ts";
import type { Scope } from "#scope.ts";
import { Ui } from "#ui.ts";

/** The real directories of the excluded skills, wherever a harness or the canonical copy has one. */
async function resolvePrivateDirs(scope: Scope, excluded: ExcludedNames | undefined) {
  const names = [...(excluded?.skills ?? [])];

  const bases = [
    skillsDir(scope),
    ...AllSkillAdapters.flatMap((adapter) =>
      readsCanonicalSkills(adapter, scope) ? [] : [adapter.skills.directory(scope)]
    ),
  ];

  const dirs = await Promise.all(
    names.flatMap((name) =>
      bases.map(async (base) => await resolveIfPresent(path.join(base, name)))
    )
  );

  return [...new Set(dirs.filter((dir) => dir !== undefined))];
}

export interface ImportCandidate<Entry> {
  id: string;
  name: string;
  entry: Entry;
}

/** Names that an import must skip, because another manifest declares or owns them. */
export interface ExcludedNames {
  skills: Set<string>;
  mcp: Set<string>;
}

/**
 * Read only the selected scope. No binaries, network requests or environment expansion. Entries of
 * the local manifest are `excluded`, so that a shared import never publishes them.
 */
export async function discoverImports(scope: Scope, excluded?: ExcludedNames) {
  const discoverable = AllAdapters.filter((adapter) => !adapter.optIn);

  const agents = discoverable
    .filter((adapter) => adapter.detect(scope))
    .map((adapter) => adapter.id);

  const lock = await readSkillsLock(scope);
  const canonical = await listSkillDirs(skillsDir(scope));
  const skills: Array<ImportCandidate<SkillEntry> & { directory: string }> = [];
  const seen = new Set<string>();

  const privateDirs = await resolvePrivateDirs(scope, excluded);

  const isPrivate = (name: string, resolved: string) =>
    excluded?.skills.has(name) === true ||
    privateDirs.some((dir) => resolved === dir || resolved.startsWith(`${dir}${path.sep}`));

  for (const skill of canonical) {
    // oxlint-disable-next-line no-await-in-loop
    const resolved = await realpath(skill.dir);
    seen.add(resolved);

    // A link under another name, such as `renamed -> alpha`, still shows a private skill.
    if (isPrivate(skill.name, resolved)) {
      continue;
    }

    skills.push({
      directory: skill.dir,
      id: `shared:${skill.name}`,
      name: skill.name,
      entry: skillEntry(scope, skill.dir, lock.skills[skill.name]),
    });
  }

  const mcp: Array<ImportCandidate<McpEntry>> = [];

  for (const adapter of discoverable) {
    if (hasSkills(adapter) && !readsCanonicalSkills(adapter, scope)) {
      // oxlint-disable-next-line no-await-in-loop
      const installed = await adapter.skills.list(scope);

      for (const skill of installed) {
        // oxlint-disable-next-line no-await-in-loop
        const resolved = await realpath(skill.dir);

        if (seen.has(resolved) || isPrivate(skill.name, resolved)) {
          continue;
        }

        seen.add(resolved);
        skills.push({
          directory: skill.dir,
          id: `${adapter.id}:${skill.name}`,
          name: skill.name,
          entry: { ...skillEntry(scope, skill.dir, lock.skills[skill.name]), agents: [adapter.id] },
        });
      }
    }

    // oxlint-disable-next-line no-await-in-loop
    const servers = await adapter.mcp.list(scope);

    for (const server of servers) {
      if (excluded?.mcp.has(server.name)) {
        continue;
      }

      try {
        const entry = adapter.mcp.import(server);
        // Verify the inverse mapping preserves supported reference syntax before offering it.
        adapter.mcp.render(createServer(server.name, entry));
        mcp.push({
          id: `${adapter.id}:${server.name}`,
          name: server.name,
          entry: { ...entry, agents: [adapter.id] },
        });
      } catch (error) {
        if (!(error instanceof OperationError) && !(error instanceof UsageError)) {
          throw error;
        }

        Ui.warn(`Skipping ${adapter.id}:${server.name}: ${error.message}`);
      }
    }
  }

  return { agents, skills, mcp };
}

function skillEntry(scope: Scope, dir: string, locked: LockedSkill | undefined): SkillEntry {
  const source = locked === undefined ? relativeSource(scope, dir) : lockedSource(scope, locked);
  const entry: SkillEntry = { source };

  if (locked?.ref !== undefined) {
    entry.ref = locked.ref;
  }

  if (locked?.skillName !== undefined) {
    entry.skill = locked.skillName;
  }

  if (locked?.installMode === "copy") {
    entry.copy = true;
  }

  if (locked?.skillPath !== undefined) {
    entry.path = path.posix.dirname(locked.skillPath);
  }

  return entry;
}

function lockedSource(scope: Scope, locked: LockedSkill) {
  if (locked.sourceType === "local") {
    return relativeSource(scope, locked.source);
  }

  if (["github", "gitlab", "git", "download", "well-known"].includes(locked.sourceType)) {
    return locked.sourceUrl ?? locked.source;
  }

  throw new OperationError(`Cannot import skill source type ${locked.sourceType}.`);
}

function relativeSource(scope: Scope, dir: string) {
  const relative = path
    .relative(path.dirname(manifestPath(scope)), dir)
    .split(path.sep)
    .join("/");

  if (path.isAbsolute(relative)) {
    return relative;
  }

  return relative.startsWith(".") ? relative : `./${relative}`;
}

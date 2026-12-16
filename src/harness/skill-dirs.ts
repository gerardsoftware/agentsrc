import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { OperationError } from "#errors.ts";
import type { HarnessSkill, SkillOperations } from "#harness/registry.ts";
import { collectSkillFiles, isInside } from "#lock/hash.ts";
import type { SkillFile } from "#lock/hash.ts";
import { skillsDir } from "#scope.ts";
import type { Scope } from "#scope.ts";
import { readText } from "#util/read-text.ts";

/** Skills in `dir`: each sub-directory, or link to one, that holds a `SKILL.md`. */
export async function listSkillDirs(dir: string): Promise<Array<HarnessSkill>> {
  if (!existsSync(dir)) {
    return [];
  }

  const names = await readdir(dir);

  return names
    .toSorted()
    .filter((name) => existsSync(path.join(dir, name, "SKILL.md")))
    .map((name) => ({ dir: path.join(dir, name), name }));
}

export async function findSkillDir(dir: string, name: string) {
  const target = path.join(dir, name);

  const stats = await readSkillStats(target);

  return stats === undefined ? undefined : { dir: target, name };
}

async function readSkillStats(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }

    throw error;
  }
}

/**
 * The skills operations for a harness that has its own skill directory. A skill is a relative
 * link to its source directory, or a copy when the skill asks for one or linking fails.
 */
export function createLinkedSkills(getDir: (scope: Scope) => string): SkillOperations {
  return {
    directory: getDir,
    async add(scope, skill) {
      const target = path.join(getDir(scope), skill.name);

      if (path.relative(target, skill.dir) === "") {
        return;
      }

      const canonical = path.join(skillsDir(scope), skill.name);
      const existing = await findSkillDir(getDir(scope), skill.name);

      if (
        existing !== undefined &&
        !skill.force &&
        !(await isManagedSkillTarget(target, skill.dir, canonical, skill.previousDirs))
      ) {
        throw new OperationError(
          `Cannot replace unmanaged skill ${target}. Use --force to take it over.`
        );
      }

      if (skill.copy) {
        await copySkill(skill.dir, target);

        return;
      }

      await mkdir(path.dirname(target), { recursive: true });
      await rm(target, { force: true, recursive: true });

      try {
        await linkDirectory(skill.dir, target);
      } catch {
        // Some filesystems and Windows accounts cannot create links. skills.sh copies then, too.
        await copySkill(skill.dir, target);
      }
    },

    find: (scope, name) => findSkillDir(getDir(scope), name),

    list: (scope) => listSkillDirs(getDir(scope)),

    async remove(scope, name, source, previousSources) {
      const target = path.join(getDir(scope), name);

      if (source !== undefined && path.relative(target, source) === "") {
        return;
      }

      const canonical = path.join(skillsDir(scope), name);

      if (await isManagedSkillTarget(target, source ?? canonical, canonical, previousSources)) {
        // `rm` on a link removes the link, not its target.
        await rm(target, { force: true, recursive: true });
      }
    },
  };
}

/** An older installation may still point to the shared directory. */
export async function isManagedSkillTarget(
  target: string,
  source: string,
  canonical: string,
  previousSources: ReadonlyArray<string> = []
) {
  if (await isOwnedSkill(target, source)) {
    return true;
  }

  const otherSources = new Set([canonical, ...previousSources]);

  const owned = await Promise.all(
    [...otherSources].map(async (dir) =>
      path.relative(target, dir) === "" ? false : await isOwnedSkill(target, dir)
    )
  );

  return owned.includes(true);
}

/** Ownership survives edits to a copy, and dangling links can still be identified. */
export async function isOwnedSkill(target: string, canonical: string) {
  if (path.resolve(target) === path.resolve(canonical)) {
    return true;
  }

  const stats = await readSkillStats(target);

  if (stats === undefined) {
    return false;
  }

  if (stats.isSymbolicLink()) {
    return path.resolve(path.dirname(target), await readlink(target)) === path.resolve(canonical);
  }

  if (!stats.isDirectory()) {
    return false;
  }

  const marker = await readText(path.join(target, "metadata.json"));

  return marker === ownershipMarker(target, canonical);
}

async function copySkill(source: string, target: string) {
  await writeSkillDirectory(target, await collectSkillFiles(source));
  // skills.sh excludes metadata.json from content hashes and copied source files.
  await writeFile(path.join(target, "metadata.json"), ownershipMarker(target, source));
}

/** Validate paths before replacing the destination with the prepared skill files. */
export async function writeSkillDirectory(target: string, files: Array<SkillFile>) {
  const destinations = files.map((file) => {
    const destination = path.resolve(target, file.path);

    if (!isInside(target, destination)) {
      throw new OperationError(`The file ${file.path} resolves outside ${target}.`);
    }

    return { destination, file };
  });

  await rm(target, { force: true, recursive: true });
  await mkdir(target, { recursive: true });

  await Promise.all(
    destinations.map(async ({ destination, file }) => {
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.content);
      // Set the mode after writing so the umask does not change it.
      await chmod(destination, file.mode);
    })
  );
}

function ownershipMarker(target: string, canonical: string) {
  return JSON.stringify({
    agentsrc: 1,
    canonical: path.relative(target, canonical).split(path.sep).join("/"),
  });
}

/** True when `target` is a link, as opposed to a copied directory. */
export async function isLink(target: string) {
  try {
    const stats = await lstat(target);

    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

async function linkDirectory(source: string, target: string) {
  if (process.platform === "win32") {
    // A junction needs no elevated rights, but it must point to an absolute path.
    await symlink(path.resolve(source), target, "junction");

    return;
  }

  await symlink(path.relative(path.dirname(target), source), target);
}

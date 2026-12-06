import path from "node:path";

import type { SkillAdapter, SkillOperations } from "#harness/registry.ts";
import { findSkillDir, listSkillDirs } from "#harness/skill-dirs.ts";
import { skillsDir } from "#scope.ts";
import type { Scope } from "#scope.ts";

/**
 * The skills operations for a harness that reads `.agents/skills` itself. The canonical copy is
 * already where the harness looks, so there is nothing to add or remove.
 */
export const UniversalSkills: SkillOperations = {
  directory: skillsDir,
  async add() {
    // Nothing to do: the harness reads the canonical copy.
  },

  find: (scope, name) => findSkillDir(skillsDir(scope), name),

  list: (scope) => listSkillDirs(skillsDir(scope)),

  async remove() {
    // Nothing to do: removing the canonical copy removes the skill.
  },
};

/**
 * True when the harness reads `.agents/skills` itself in `scope`, so a skill needs no link or copy
 * there and its `agents` cannot hide it from the harness.
 */
export function readsCanonicalSkills(adapter: SkillAdapter, scope: Scope) {
  return path.resolve(adapter.skills.directory(scope)) === path.resolve(skillsDir(scope));
}

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Where a command reads and writes: one project, or the user's home. */
export type Scope =
  | { kind: "project"; root: string; local?: { repository: string } }
  | { kind: "global"; root: string; local?: true };

const AgentsDir = ".agents";
const ManifestName = "agents.toml";
const LocalManifestName = "agents.local.toml";
const LocalLockName = "agents.local.lock";

export function resolveScope(options: { global: boolean; cwd: string }): Scope {
  if (options.global) {
    return { kind: "global", root: homedir() };
  }

  return { kind: "project", root: findProjectRoot(options.cwd) };
}

export function manifestPath(scope: Scope) {
  return scope.local
    ? localManifestPath(scope.root)
    : path.join(scope.root, AgentsDir, ManifestName);
}

export function agentsLockPath(scope: Scope) {
  return scope.local ? localLockPath(scope.root) : path.join(scope.root, AgentsDir, "agents.lock");
}

/** The private manifest in the project or home directory. */
export function localManifestPath(root: string) {
  return path.join(root, AgentsDir, LocalManifestName);
}

/** The lock of the private manifest, which records what that manifest owns. */
export function localLockPath(root: string) {
  return path.join(root, AgentsDir, LocalLockName);
}

export function skillsDir(scope: Scope) {
  return path.join(scope.root, AgentsDir, "skills");
}

export function skillsLockPath(scope: Scope) {
  if (scope.local) {
    return path.join(scope.root, AgentsDir, "skills-lock.local.json");
  }

  if (scope.kind === "project") {
    return path.join(scope.root, "skills-lock.json");
  }

  const stateHome = process.env.XDG_STATE_HOME;

  if (stateHome) {
    return path.join(stateHome, "skills", ".skill-lock.json");
  }

  return path.join(scope.root, AgentsDir, ".skill-lock.json");
}

/** True when `file` exists. A link counts even when it points nowhere. */
export function hasEntry(file: string) {
  try {
    lstatSync(file);

    return true;
  } catch {
    return false;
  }
}

function hasManifest(dir: string) {
  return [ManifestName, LocalManifestName, LocalLockName].some((name) =>
    hasEntry(path.join(dir, AgentsDir, name))
  );
}

/**
 * The nearest ancestor that holds a shared or local manifest, or a local lock, or `cwd` when there
 * is none. A checkout with only a local layer is still found from a subdirectory, even after its
 * local manifest was deleted, so that the lock's entries can be cleaned up.
 */
function findProjectRoot(cwd: string) {
  const start = path.resolve(cwd);
  const home = homedir();
  let dir = start;

  while (true) {
    // `~/.agents/agents.toml` is the global manifest, never a project manifest.
    if (dir !== home && hasManifest(dir)) {
      return dir;
    }

    const parent = path.dirname(dir);

    if (parent === dir) {
      return start;
    }

    dir = parent;
  }
}

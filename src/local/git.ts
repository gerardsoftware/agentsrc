import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import type { Scope } from "#scope.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { withFileLock } from "#util/file-lock.ts";
import { readText } from "#util/read-text.ts";

/**
 * A project's local layer keeps its files out of Git. Paths it creates are listed one by one in
 * the repository's `info/exclude`, which Git never shares. Harness config files that also hold
 * shared entries are never excluded by agentsrc: the user must already ignore them.
 *
 * Every worktree of a repository reads the same `info/exclude`, and Claude Code keeps the local MCP
 * servers of all of them under one key. A registry in the common Git directory records which
 * project owns each excluded path and each such server, so one project never releases or replaces
 * what another one still uses.
 *
 * An owner is a project root inside one worktree. The worktree part is an ID that agentsrc stores
 * in the worktree's own Git directory, so it survives `git worktree move` and disappears with
 * `git worktree prune`. The project part is the root's path relative to the worktree, so separate
 * projects in one worktree are separate owners.
 */

const run = promisify(execFile);

const BlockStart = "# agentsrc: private files of local manifests. arc edits this block.";
const BlockEnd = "# agentsrc: end";

/** Appended to an ownership refusal: a deleted worktree keeps its claims until Git prunes it. */
export const PruneHint =
  " If that worktree was deleted without `git worktree remove`, run `git worktree prune`.";

/** Owners by excluded pattern, and one owner per name in each namespace of exclusive names. */
interface Registry {
  version: 2;
  paths: Record<string, Array<string>>;
  names: Record<string, Record<string, string>>;
}

const RegistrySchema = z.object({
  names: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  paths: z.record(z.string(), z.array(z.string())).optional(),
});

/** The top level of the Git work tree that holds `root`. The local layer needs one. */
export async function findRepository(root: string) {
  const top = await findWorkTree(root);

  if (top === undefined) {
    throw new OperationError(
      `${root} is not in a Git work tree. The local manifest keeps files out of Git, so it needs one.`
    );
  }

  return top;
}

/**
 * The main worktree of the repository that holds `root`. Claude Code keys the local MCP servers of
 * every linked worktree by it.
 */
export async function findMainWorktree(root: string) {
  const [main] = await listWorktrees(root);

  return main ?? (await findRepository(root));
}

/**
 * Lists each path in `info/exclude`, so that Git does not publish it, and records this worktree as
 * an owner. Fails, and leaves the exclusions as they were, when Git tracks a path, when a
 * directory on the way to it is a link, or when another rule makes Git publish it anyway.
 */
export async function excludeLocalPaths(scope: Scope, files: Array<string>) {
  const repository = requireRepository(scope);
  const relative = await assertPrivatePaths(scope, files);
  const owner = await getOwner(repository, scope.root, { create: true });

  // The snapshot, the edit and a restore form one step, so no other run's edit is lost.
  await withRepositoryLock(repository, async () => {
    const before = await readState(repository);

    await editRegistry(repository, owner, (registry) => {
      for (const pattern of relative.map(toPattern)) {
        const owners = registry.paths[pattern] ?? [];
        registry.paths[pattern] = owners.includes(owner) ? owners : [...owners, owner];
      }
    });

    const published = await findPublished(repository, relative);

    if (published.length > 0) {
      await restoreState(before);

      throw new OperationError(
        `Git does not ignore ${published.join(", ")} even when info/exclude lists it: a negating rule such as \`!${published[0]}\` in a .gitignore file publishes it. Remove that rule first. Nothing was changed.`
      );
    }
  });
}

/**
 * Fails when Git tracks or stages a path, a directory on the way to it is a link, or the path is
 * in another repository, such as a nested one, that does not ignore it. Writes nothing. Returns the paths relative to
 * the work tree.
 */
export async function assertPrivatePaths(scope: Scope, files: Array<string>, purpose = "use") {
  const repository = requireRepository(scope);
  await Promise.all(files.map((file) => assertNoLinkedParent(scope, file)));
  const relative = await Promise.all(files.map((file) => toRepositoryPath(scope, file)));
  await assertUntracked(repository, relative, purpose);

  // `info/exclude` of this repository cannot hide a path from another one, such as a nested one.
  const nested = await Promise.all(files.map((file) => findPublishingTree(file, repository)));
  const first = nested.find((found) => found !== undefined);

  if (first !== undefined) {
    throw new OperationError(
      `${describeTarget(first)} is in another Git work tree, ${first.top}, and Git does not ignore it there. The local manifest cannot keep it out of Git. Ignore it in that repository, or remove the repository.`
    );
  }

  return relative;
}

/**
 * Fails unless Git would ignore every path once `info/exclude` lists it: a rule in a .gitignore
 * file, such as `!/.agents/agents.local.toml`, takes precedence over `info/exclude`. Also fails
 * as `assertPrivatePaths` does. Writes nothing in the repository, so a dry run and a check before
 * other changes can use it.
 */
export async function assertExcludable(scope: Scope, files: Array<string>) {
  const repository = requireRepository(scope);
  const relative = await assertPrivatePaths(scope, files);
  // Git reads `core.excludesFile` after `info/exclude`, so the listed patterns decide only where
  // no other rule matches. The anchored patterns always match, so a path stays published exactly
  // when a rule that Git reads first publishes it. A negating rule in `info/exclude` itself makes
  // the check refuse even when the agentsrc block would come after it.
  const dir = await mkdtemp(path.join(tmpdir(), "agentsrc-exclude-"));

  try {
    const patterns = path.join(dir, "exclude");
    await writeFile(patterns, relative.map((file) => `${toPattern(file)}\n`).join(""));
    const config = ["-c", `core.excludesFile=${patterns}`];
    const published = await findPublished(repository, relative, config);

    if (published.length > 0) {
      throw new OperationError(
        `Git does not ignore ${published.join(", ")} even when info/exclude lists it: a negating rule such as \`!${published[0]}\` in a .gitignore file publishes it. Remove that rule first. Nothing was changed.`
      );
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

/**
 * As `assertPrivatePaths`, and also fails when a file is a link: a write would replace the file it
 * points to, which Git may publish.
 */
export async function assertPrivateFiles(scope: Scope, files: Array<string>) {
  const linked = await Promise.all(files.map((file) => isLink(file)));
  const first = files.find((_, index) => linked[index]);

  if (first !== undefined) {
    throw new OperationError(
      `${first} is a symbolic link. The local manifest and its locks must be regular files, so that no write reaches a file that Git publishes.`
    );
  }

  return await assertPrivatePaths(scope, files);
}

/**
 * Gives up this project's claim on paths after the local layer stopped using them. A path leaves
 * `info/exclude` only when no other live project still owns it.
 */
export async function releaseLocalPaths(scope: Scope, files: Array<string>) {
  if (files.length === 0) {
    return;
  }

  const repository = requireRepository(scope);
  const relative = await Promise.all(files.map((file) => toRepositoryPath(scope, file)));
  const owner = await getOwner(repository, scope.root, { create: true });

  await editRegistry(repository, owner, (registry) => {
    for (const pattern of relative.map(toPattern)) {
      const owners = (registry.paths[pattern] ?? []).filter((item) => item !== owner);
      registry.paths[pattern] = owners;
    }
  });
}

/**
 * Paths that the local manifest of another project or worktree keeps out of Git. A shared skill
 * there would never be published, because every worktree reads the same `info/exclude`.
 */
export async function findForeignExclusions(root: string, files: Array<string>) {
  if (files.length === 0) {
    return [];
  }

  let repository;

  try {
    repository = await findWorkTree(root);
  } catch {
    // Without Git there is no exclusion, and a shared install needs no Git.
    return [];
  }

  if (repository === undefined) {
    return [];
  }

  const owner = await getOwner(repository, root, { create: false });
  const registry = await readRegistry(repository);
  const owners = await readOwners(repository);
  const realRoot = await realpath(root);

  return files.flatMap((file) => {
    const inside = path.relative(root, file);

    const relative = path
      .relative(repository, path.join(realRoot, inside))
      .split(path.sep)
      .join("/");

    const others = (registry.paths[toPattern(relative)] ?? []).filter(
      (item) => item !== owner && owners.isLive(item)
    );

    return others.map((other) => ({ file: relative, owner: owners.describe(other) }));
  });
}

/**
 * Drops the claims of projects that no longer exist, and the exclusions only they needed. A
 * shared install runs it first, so it can publish a path that a pruned worktree kept private.
 */
export async function dropStaleExclusions(root: string) {
  let repository;

  try {
    repository = await findWorkTree(root);
  } catch {
    // Without Git there is nothing to drop, and a shared install needs no Git.
    return;
  }

  if (repository === undefined) {
    return;
  }

  const files = await getFiles(repository);

  if ((await readText(files.registry)) === undefined) {
    return;
  }

  const owner = await getOwner(repository, root, { create: false });

  await editRegistry(repository, owner, () => {
    // Nothing changes; the edit only drops the claims that are no longer live.
  });
}

/**
 * The project root of the live local manifest that owns `name` in `namespace`, when it is not this
 * project's.
 */
export async function findOtherOwner(scope: Scope, namespace: string, name: string) {
  const repository = requireRepository(scope);
  const owner = await getOwner(repository, scope.root, { create: false });
  const registry = await readRegistry(repository);
  const current = registry.names[namespace]?.[name];

  if (current === undefined || current === owner) {
    return;
  }

  const owners = await readOwners(repository);

  return owners.isLive(current) ? owners.describe(current) : undefined;
}

/** Records this project as the only owner of `name`. Fails when another live project owns it. */
export async function claimName(scope: Scope, namespace: string, name: string) {
  const repository = requireRepository(scope);

  // The check and the claim form one step, so two projects cannot both take a free name.
  await withRepositoryLock(repository, async () => {
    const other = await findOtherOwner(scope, namespace, name);

    if (other !== undefined) {
      throw new OperationError(
        `${name} belongs to the local manifest of the project ${other}. Use another name.${PruneHint}`
      );
    }

    const owner = await getOwner(repository, scope.root, { create: true });

    await editRegistry(repository, owner, (registry) => {
      registry.names[namespace] = { ...registry.names[namespace], [name]: owner };
    });
  });
}

/** Gives up this project's claim on `name`. A claim of another live project stays. */
export async function releaseName(scope: Scope, namespace: string, name: string) {
  const repository = requireRepository(scope);

  await withRepositoryLock(repository, async () => {
    if ((await findOtherOwner(scope, namespace, name)) !== undefined) {
      return;
    }

    const owner = await getOwner(repository, scope.root, { create: true });

    await editRegistry(repository, owner, (registry) => {
      const { [name]: _released, ...rest } = registry.names[namespace] ?? {};
      registry.names[namespace] = rest;
    });
  });
}

/**
 * Runs `step` while this run alone may change the local-layer state of the repository that holds
 * the local scope: the registry, `info/exclude`, and what the registry guards, such as Claude
 * Code's local servers. Another agentsrc run in any worktree of the repository waits for it.
 */
export async function withLocalLock<Result>(scope: Scope, step: () => Promise<Result>) {
  return await withRepositoryLock(requireRepository(scope), step);
}

/**
 * As `withLocalLock`, for a shared project at `root`: runs `step` under the lock of the repository
 * that holds it, or without a lock when no Git work tree holds it.
 */
export async function withCheckoutLock<Result>(root: string, step: () => Promise<Result>) {
  let repository;

  try {
    repository = await findWorkTree(root);
  } catch {
    // Without Git there is no local layer to guard, and a shared run needs no Git.
  }

  return repository === undefined ? await step() : await withRepositoryLock(repository, step);
}

/**
 * Fails unless Git already ignores `file` and does not track it. A harness config that the local
 * layer writes may also hold shared entries, so agentsrc never decides to hide it.
 */
export async function assertIgnoredFile(scope: Scope, file: string, harness: string) {
  const repository = requireRepository(scope);
  await assertNoLinkedParent(scope, file);

  if (await isLink(file)) {
    throw new OperationError(
      `${file} is a symbolic link. ${harness} cannot hold local MCP servers there.`
    );
  }

  const relative = await toRepositoryPath(scope, file);
  await assertUntracked(repository, [relative]);

  const published = await findPublished(repository, [relative]);

  if (published.length > 0) {
    throw new OperationError(
      `Git does not ignore ${file}, so ${harness} cannot hold local MCP servers there. Ignore the file first, or leave ${harness} out of the server's \`agents\`.`
    );
  }

  // A repository nested in the checkout, such as one in `.codex/`, has its own ignore rules.
  await assertUnpublished(file, `${harness}'s config file`);
}

/**
 * Fails when a write to `file` would land in any Git work tree that does not ignore it: this
 * checkout, another worktree of its repository, or another repository. Links on the way, even a
 * link whose target does not exist yet, are followed to where the write would go. Writes nothing.
 */
export async function assertUnpublished(file: string, description: string) {
  const found = await findPublishingTree(file);

  if (found !== undefined) {
    throw new OperationError(
      `${description} ${describeTarget(found)} is in the Git work tree ${found.top}, and Git does not ignore it. Local MCP servers would be published there. Ignore it, or move it out of the work tree.`
    );
  }
}

/**
 * The innermost Git work tree that a write to `file` would reach and that tracks the path or does
 * not ignore it, unless that work tree is `except`. Links on the way are followed. Writes nothing.
 */
async function findPublishingTree(file: string, except?: string) {
  const real = await resolveWriteTarget(file);
  const top = await findEnclosingWorkTree(await findExistingAncestor(real));

  if (top === undefined || top === except) {
    return;
  }

  const relative = path.relative(top, real).split(path.sep).join("/");
  const tracked = await listTracked(top, [relative]);
  const published = await findPublished(top, [relative]);

  return tracked.length > 0 || published.length > 0 ? { file, real, top } : undefined;
}

/** The path as given, and where it leads when a link redirects it. */
function describeTarget({ file, real }: { file: string; real: string }) {
  return real === path.resolve(file) ? file : `${file} (${real})`;
}

/**
 * True when a path that `path.relative` returned leaves its base. A name that only starts with
 * `..`, such as `..claude`, stays inside.
 */
export function isOutside(relative: string) {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function requireRepository(scope: Scope) {
  if (scope.kind !== "project" || scope.local === undefined) {
    throw new OperationError("Only a project's local layer uses Git exclusions.");
  }

  return scope.local.repository;
}

async function findWorkTree(root: string) {
  const isInside = await succeeds(root, ["rev-parse", "--is-inside-work-tree"]);
  const output = isInside ? await git(root, ["rev-parse", "--show-toplevel"]) : "";
  const top = output.trim();

  return top === "" ? undefined : await realpath(top);
}

/** Every worktree of the repository that still exists, the main one first. */
async function listWorktrees(root: string) {
  const output = await git(root, ["worktree", "list", "--porcelain"]);

  const records = output.split("\n\n").flatMap((record) => {
    const lines = record.split("\n");
    const first = lines.find((line) => line.startsWith("worktree "));
    const isGone = lines.some((line) => line === "bare" || line.startsWith("prunable"));

    return first === undefined || isGone ? [] : [first.slice("worktree ".length)];
  });

  const resolved = await Promise.all(records.map((dir) => resolveIfPresent(dir)));

  return resolved.filter((dir) => dir !== undefined);
}

async function assertUntracked(repository: string, relative: Array<string>, purpose = "use") {
  const tracked = await listTracked(repository, relative);

  if (tracked.length > 0) {
    throw new OperationError(
      `Git tracks ${tracked.join(", ")}. The local manifest cannot ${purpose} a path that Git publishes or stages. Remove the files from Git, or use another name.`
    );
  }
}

/** Paths at or below `relative` that are in the index, which holds staged files too. */
async function listTracked(repository: string, relative: Array<string>) {
  // Without a path, `ls-files` would list the whole index.
  if (relative.length === 0) {
    return [];
  }

  const output = await git(repository, [
    "ls-files",
    "-z",
    "--",
    ...relative.map((file) => `:(literal)${file}`),
  ]);

  return output.split("\0").filter((file) => file !== "");
}

/** The paths that Git does not ignore, with every exclude rule applied. `config` precedes the command. */
async function findPublished(
  repository: string,
  relative: Array<string>,
  config: Array<string> = []
) {
  if (relative.length === 0) {
    return [];
  }

  const input = relative.map((file) => `${file}\0`).join("");
  const args = [...config, "check-ignore", "-z", "--stdin"];
  const result = await gitStatus(repository, args, input);
  const ignored = new Set(result.stdout.split("\0").filter((file) => file !== ""));

  return relative.filter((file) => !ignored.has(file));
}

/** Fails when a directory between the project root and `file` is a link. */
async function assertNoLinkedParent(scope: Scope, file: string) {
  const parts = path.relative(scope.root, file).split(path.sep).slice(0, -1);

  const dirs = parts.map((_, index) => path.join(scope.root, ...parts.slice(0, index + 1)));
  const linked = await Promise.all(dirs.map((dir) => isLink(dir)));
  const first = dirs.find((_, index) => linked[index]);

  if (first !== undefined) {
    throw new OperationError(
      `${first} is a symbolic link. The local manifest cannot keep files behind it out of Git.`
    );
  }
}

/** The path relative to the work tree, with `/` separators, as Git names it. */
async function toRepositoryPath(scope: Scope, file: string) {
  const repository = requireRepository(scope);
  const root = await realpath(scope.root);
  const inside = path.relative(scope.root, file);

  if (isOutside(inside)) {
    throw new OperationError(`${file} is outside the project ${scope.root}.`);
  }

  return path.relative(repository, path.join(root, inside)).split(path.sep).join("/");
}

/** How many links `resolveWriteTarget` follows before it gives up, as the kernel does. */
const MaxLinks = 40;

/**
 * The real path that a write to `file` reaches. Existing links are resolved, a missing part is
 * joined as it is, and a link whose target is missing leads to that target, which a write creates.
 */
async function resolveWriteTarget(file: string, followed = 0): Promise<string> {
  const absolute = path.resolve(file);

  try {
    return await realpath(absolute);
  } catch {
    // Some part is missing, or a link leads nowhere yet. Resolve it one part at a time.
  }

  if (followed > MaxLinks) {
    throw new OperationError(`${file} leads through too many symbolic links.`);
  }

  const parent = path.dirname(absolute);

  if (parent === absolute) {
    return absolute;
  }

  const joined = path.join(await resolveWriteTarget(parent, followed + 1), path.basename(absolute));
  let target;

  try {
    target = await readlink(joined);
  } catch {
    // Not a link: the part is missing, and a write creates it here.
    return joined;
  }

  return await resolveWriteTarget(path.resolve(path.dirname(joined), target), followed + 1);
}

/** The nearest directory at or above the real path `file` that exists. */
async function findExistingAncestor(file: string): Promise<string> {
  try {
    const stats = await stat(file);

    if (stats.isDirectory()) {
      return file;
    }
  } catch {
    // Missing: its parent decides.
  }

  const parent = path.dirname(file);

  return parent === file ? file : await findExistingAncestor(parent);
}

/**
 * The top of the innermost Git work tree that holds the existing directory `dir`, or nothing when
 * no work tree holds it. A Git directory itself is not part of a work tree.
 */
async function findEnclosingWorkTree(dir: string) {
  const inside = await gitStatus(dir, ["rev-parse", "--is-inside-work-tree"]);

  if (inside.code !== 0) {
    if (/not a git repository/iu.test(inside.stderr)) {
      return;
    }

    // Git refused to read a repository there, for example one that another user owns. It might
    // publish the file, so nothing is written.
    throw new OperationError(
      `Git cannot tell whether ${dir} is in a work tree: ${inside.stderr.trim()}`
    );
  }

  if (inside.stdout.trim() !== "true") {
    return;
  }

  const top = await git(dir, ["rev-parse", "--show-toplevel"]);

  return await realpath(top.trim());
}

/** An anchored pattern that matches exactly one path. */
function toPattern(relative: string) {
  const escaped = relative.replaceAll(/[\\*?[]/gu, (character) => `\\${character}`);

  return `/${escaped.endsWith(" ") ? `${escaped.slice(0, -1)}\\ ` : escaped}`;
}

/** The real path of `file`, or nothing when it does not exist. */
export async function resolveIfPresent(file: string): Promise<string | undefined> {
  try {
    return await realpath(file);
  } catch {
    // Nothing is there, so nothing can be resolved.
  }
}

const IdFile = path.join("agentsrc", "worktree-id");

/**
 * The owner of the project at `root`: this worktree's ID and the root's path inside the worktree.
 * Without `create`, a worktree that has no ID yet gets a placeholder that owns nothing.
 */
async function getOwner(repository: string, root: string, options: { create: boolean }) {
  const gitDir = await git(repository, ["rev-parse", "--absolute-git-dir"]);
  const id = await readWorktreeId(gitDir.trim(), options);
  const inside = path.relative(await realpath(repository), await realpath(root));

  return `${id}:${inside === "" ? "." : inside.split(path.sep).join("/")}`;
}

/** The ID in a worktree's own Git directory. `create` writes a new one when there is none. */
async function readWorktreeId(gitDir: string, options: { create: boolean }) {
  const file = path.join(gitDir, IdFile);
  const existing = await readTrimmed(file);

  if (existing !== undefined) {
    return existing;
  }

  if (!options.create) {
    return "none";
  }

  await mkdir(path.dirname(file), { recursive: true });

  try {
    await writeFile(file, `${randomUUID()}\n`, { flag: "wx" });
  } catch {
    // Another process wrote it first; its ID is the one to use.
  }

  return (await readTrimmed(file)) ?? "none";
}

/** The text of `file` without surrounding space, or nothing when it is missing or blank. */
async function readTrimmed(file: string) {
  const text = await readText(file);
  const trimmed = text?.trim();

  return trimmed === "" ? undefined : trimmed;
}

/**
 * The worktrees whose Git directories still exist, by ID, with the path each one has now. The
 * path is unknown when a worktree was moved without Git, until `git worktree repair` runs.
 */
async function readWorktreeIds(repository: string) {
  const output = await git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  const common = output.trim();
  const [main] = await listWorktrees(repository);
  const worktrees = new Map<string, string | undefined>();
  const mainId = await readTrimmed(path.join(common, IdFile));

  if (mainId !== undefined) {
    worktrees.set(mainId, main);
  }

  let linked: Array<string> = [];

  try {
    linked = await readdir(path.join(common, "worktrees"));
  } catch {
    // A repository without linked worktrees has no such directory.
  }

  await Promise.all(
    linked.map(async (name) => {
      const admin = path.join(common, "worktrees", name);
      const id = await readTrimmed(path.join(admin, IdFile));

      if (id === undefined) {
        return;
      }

      const gitFile = await readTrimmed(path.join(admin, "gitdir"));

      // `worktree.useRelativePaths` stores the path relative to the administrative directory.
      const dir =
        gitFile === undefined
          ? undefined
          : await resolveIfPresent(path.dirname(path.resolve(admin, gitFile)));

      worktrees.set(id, dir);
    })
  );

  return worktrees;
}

/**
 * Tells which owners are live. An owner is live while its worktree's Git directory exists, and
 * its project root exists in that worktree. When the worktree's path is unknown, its projects
 * stay live, so their files stay out of Git.
 */
async function readOwners(repository: string) {
  const worktrees = await readWorktreeIds(repository);

  const locate = (owner: string) => {
    const split = owner.indexOf(":");

    if (split === -1 || !worktrees.has(owner.slice(0, split))) {
      return;
    }

    const dir = worktrees.get(owner.slice(0, split));
    const inside = owner.slice(split + 1);

    return { project: dir === undefined ? undefined : path.join(dir, inside), inside };
  };

  return {
    describe(owner: string) {
      const found = locate(owner);

      return found?.project ?? `${found?.inside ?? owner} in a worktree that Git cannot find`;
    },
    isLive(owner: string) {
      const found = locate(owner);

      return found !== undefined && (found.project === undefined || existsSync(found.project));
    },
  };
}

/** Runs `step` under the registry lock shared by all worktrees of the repository. */
async function withRepositoryLock<Result>(repository: string, step: () => Promise<Result>) {
  const { lock } = await getFiles(repository);

  return await withFileLock(lock, step);
}

async function getFiles(repository: string) {
  const common = await git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  const exclude = await git(repository, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);

  return {
    exclude: exclude.trim(),
    lock: path.join(common.trim(), "agentsrc", "local.lock"),
    registry: path.join(common.trim(), "agentsrc", "local.json"),
  };
}

async function readRegistry(repository: string): Promise<Registry> {
  const files = await getFiles(repository);

  return parseRegistry(await readText(files.registry), files.registry);
}

function parseRegistry(text: string | undefined, file: string): Registry {
  if (text === undefined || text.trim() === "") {
    return { names: {}, paths: {}, version: 2 };
  }

  let parsed;

  try {
    parsed = RegistrySchema.parse(JSON.parse(text));
  } catch {
    throw new OperationError(`${file} is not a valid agentsrc registry. Fix or delete it.`);
  }

  return { names: parsed.names ?? {}, paths: parsed.paths ?? {}, version: 2 };
}

/** Snapshots both files, so a failed check can put them back. */
async function readState(repository: string) {
  const files = await getFiles(repository);

  return {
    exclude: { file: files.exclude, text: await readText(files.exclude) },
    registry: { file: files.registry, text: await readText(files.registry) },
  };
}

async function restoreState(state: Awaited<ReturnType<typeof readState>>) {
  await Promise.all(
    [state.exclude, state.registry].map(async ({ file, text }) => {
      await (text === undefined ? removeIfPresent(file) : writeFileAtomic(file, text));
    })
  );
}

/**
 * Changes the registry, drops the claims of projects that no longer exist, and writes the
 * exclusions that the remaining claims need. `self` is the caller's owner, which is always live.
 */
async function editRegistry(repository: string, self: string, edit: (registry: Registry) => void) {
  // Reading, changing and writing both files form one step, so no other run's edit is lost.
  await withRepositoryLock(repository, async () => {
    await writeRegistry(repository, self, edit);
  });
}

async function writeRegistry(repository: string, self: string, edit: (registry: Registry) => void) {
  const files = await getFiles(repository);
  const registry = parseRegistry(await readText(files.registry), files.registry);
  const owners = await readOwners(repository);
  const isLive = (owner: string) => owner === self || owners.isLive(owner);
  edit(registry);

  const paths = Object.entries(registry.paths).flatMap(([pattern, list]) => {
    const kept = list.filter((owner) => isLive(owner));

    return kept.length > 0 ? [[pattern, kept] as const] : [];
  });

  const names = Object.entries(registry.names).map(
    ([namespace, byName]) =>
      [
        namespace,
        Object.fromEntries(Object.entries(byName).filter(([, owner]) => isLive(owner))),
      ] as const
  );

  const next: Registry = {
    names: Object.fromEntries(names.filter(([, byName]) => Object.keys(byName).length > 0)),
    paths: Object.fromEntries(paths.toSorted(([left], [right]) => left.localeCompare(right))),
    version: 2,
  };

  await mkdir(path.dirname(files.registry), { recursive: true });
  await writeFileAtomic(files.registry, `${JSON.stringify(next, undefined, 2)}\n`);
  await writeExcludes(files.exclude, Object.keys(next.paths));
}

async function writeExcludes(file: string, patterns: Array<string>) {
  const text = (await readText(file)) ?? "";
  const lines = text.split("\n");

  if (lines.at(-1) === "") {
    lines.pop();
  }

  const start = lines.indexOf(BlockStart);
  const end = start === -1 ? -1 : lines.indexOf(BlockEnd, start);
  const hasBlock = start !== -1 && end !== -1;
  const before = hasBlock ? lines.slice(0, start) : lines;
  const after = hasBlock ? lines.slice(end + 1) : [];
  const current = hasBlock ? lines.slice(start + 1, end) : [];

  if (
    patterns.length === current.length &&
    patterns.every((line, index) => line === current[index])
  ) {
    return;
  }

  const block = patterns.length === 0 ? [] : [BlockStart, ...patterns, BlockEnd];
  const result = [...before, ...block, ...after];
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, result.length === 0 ? "" : `${result.join("\n")}\n`);
}

async function removeIfPresent(file: string) {
  try {
    await unlink(file);
  } catch {
    // The file was not there before, and is not there now.
  }
}

async function isLink(file: string) {
  try {
    const stats = await lstat(file);

    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when the Git command exits with 0. */
async function succeeds(cwd: string, args: Array<string>) {
  const result = await gitStatus(cwd, args);

  return result.code === 0;
}

/** Runs Git and reports its exit code instead of failing on a non-zero one. */
async function gitStatus(cwd: string, args: Array<string>, input?: string) {
  try {
    return { code: 0, stderr: "", stdout: await git(cwd, args, input) };
  } catch (error) {
    if (error instanceof OperationError) {
      throw error;
    }

    // A Git command that ran and failed reports its exit code and the output it wrote.
    const hasExited = error instanceof Error && "code" in error && Number.isInteger(error.code);
    const stdout = hasExited && "stdout" in error ? String(error.stdout) : "";
    const stderr = hasExited && "stderr" in error ? String(error.stderr) : "";

    return { code: hasExited ? Number(error.code) : 1, stderr, stdout };
  }
}

async function git(cwd: string, args: Array<string>, input?: string) {
  try {
    const pending = run("git", args, { cwd });

    if (input !== undefined) {
      // A Git command that fails early closes its input. The rejected promise reports that.
      pending.child.stdin?.on("error", () => {
        // Nothing to do: the exit code carries the failure.
      });
      pending.child.stdin?.end(input);
    }

    const result = await pending;

    return result.stdout;
  } catch (error) {
    const isMissing = error instanceof Error && "code" in error && error.code === "ENOENT";

    if (isMissing) {
      throw new OperationError("The `git` command is not on PATH. The local manifest needs it.");
    }

    throw error;
  }
}

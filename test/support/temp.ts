import { mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveScope } from "#scope.ts";

// Bun skips the repository preload when invoked from a subdirectory. Guard fixture imports too.
const sandboxRoot = process.env.ARC_TEST_ROOT;

if (
  !sandboxRoot ||
  path.resolve(import.meta.dirname, "../..") !== path.join(sandboxRoot, "work/repo")
) {
  throw new Error("Run bun run test so builds and tests use a disposable checkout.");
}

if (
  tmpdir() !== path.join(sandboxRoot, "work/tmp") ||
  resolveScope({ cwd: tmpdir(), global: false }).root !== tmpdir()
) {
  throw new Error(
    "An unsafe temporary directory or ancestor manifest would redirect test projects."
  );
}

export const TestRoot = sandboxRoot;

const TempDirs = new Set<string>();

/** Removes every temporary directory tracked by `trackTempDir` and `createTempDir`. */
export async function removeTempDirs() {
  const dirs = [...TempDirs];
  TempDirs.clear();
  await Promise.all(dirs.map((dir) => rm(dir, { force: true, recursive: true })));
}

/** Registers a temporary directory for removal by the `bun test` preload hook. */
export function trackTempDir(dir: string) {
  TempDirs.add(dir);

  return dir;
}

/**
 * Creates an empty directory that the `bun test` preload hook removes when tests finish.
 * Standalone scripts must remove directories they create themselves.
 */
export async function createTempDir() {
  return trackTempDir(await mkdtemp(path.join(tmpdir(), "agentsrc-")));
}

/** Writes files under `root`. Keys are paths relative to `root`. */
export async function writeFiles(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    // Sequential, so parent directories exist before their files.
    // oxlint-disable-next-line no-await-in-loop
    await mkdir(path.dirname(file), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(file, text);
  }
}

export async function readFileText(root: string, name: string) {
  return await readFile(path.join(root, name), "utf-8");
}

/** Records file bytes and link targets without following links outside the sandbox. */
export async function snapshotFiles(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { withFileTypes: true });

  const files = await Promise.all(
    entries.map(async (entry) => {
      const file = path.join(root, entry.name);

      if (entry.isSymbolicLink()) {
        return [[entry.name, `link:${await readlink(file)}`]];
      }

      if (entry.isDirectory()) {
        return Object.entries(await snapshotFiles(file)).map(([name, value]) => [
          path.join(entry.name, name),
          value,
        ]);
      }

      const content = await readFile(file);

      return [[entry.name, content.toString("base64")]];
    })
  );

  return Object.fromEntries(files.flat());
}

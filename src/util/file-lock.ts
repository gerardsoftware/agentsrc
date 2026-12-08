import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { link, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { readText } from "#util/read-text.ts";

/** The file locks that the current async flow holds, so a nested step does not wait for itself. */
const HeldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** How long a run waits for another one before it gives up. */
const LockTimeout = 120_000;

/** A lock file whose holder never wrote its details is stale after this long. */
const BlankLockAge = 10_000;

const LockSchema = z.object({ host: z.string(), pid: z.number(), token: z.string() });

/** Runs `step` under a reentrant file lock. Recovers locks left by exited processes on this host. */
export async function withFileLock<Result>(lock: string, step: () => Promise<Result>) {
  const held = HeldLocks.getStore() ?? new Set<string>();

  if (held.has(lock)) {
    return await step();
  }

  const token = await acquireLock(lock);

  try {
    return await HeldLocks.run(new Set([...held, lock]), step);
  } finally {
    await releaseLock(lock, token);
  }
}

async function acquireLock(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const content = JSON.stringify({ host: hostname(), pid: process.pid, token });
  const deadline = Date.now() + LockTimeout;

  for (let delay = 10; ; delay = Math.min(delay * 2, 250)) {
    try {
      // oxlint-disable-next-line no-await-in-loop
      await writeFile(file, content, { flag: "wx" });

      return token;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }

    // oxlint-disable-next-line no-await-in-loop
    if (await breakStaleLock(file)) {
      continue;
    }

    if (Date.now() > deadline) {
      throw new OperationError(
        `Another agentsrc run holds ${file}. Wait for it to finish. If no agentsrc run is active, delete the file.`
      );
    }

    // oxlint-disable-next-line no-await-in-loop
    await sleep(delay);
  }
}

/** Removes the lock when its holder is gone. True when the caller can try again at once. */
async function breakStaleLock(file: string) {
  const text = await readText(file);

  if (text === undefined) {
    return true;
  }

  if (!(await isStaleLock(file, text))) {
    return false;
  }

  // Only one waiter can move the file away. It checks that it moved the lock it judged stale.
  const moved = `${file}.${randomUUID()}.stale`;

  try {
    await rename(file, moved);
  } catch {
    // Another waiter moved it first.
    return true;
  }

  const movedText = await readText(moved);

  if (movedText !== text) {
    // A new holder took the lock in the meantime. Put its lock back unless a newer one exists.
    await link(moved, file).catch(() => {
      // A newer lock exists. The moved one is lost either way.
    });
  }

  await removeLockFile(moved);

  return true;
}

async function isStaleLock(file: string, text: string) {
  const holder = parseLock(text);

  if (holder === undefined) {
    // The holder may not have written its details yet.
    const age = await getAge(file);

    return age !== undefined && age > BlankLockAge;
  }

  const { host, pid } = holder;

  return host === hostname() && !isRunning(pid);
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function releaseLock(file: string, token: string) {
  const text = await readText(file);

  if (text !== undefined && parseLock(text)?.token === token) {
    await removeLockFile(file);
  }
}

async function removeLockFile(file: string) {
  await rm(file, { force: true }).catch(() => {
    // A failed cleanup must not replace the result of the protected operation.
  });
}

/** The holder that a lock file names, or nothing when the file holds no complete record. */
function parseLock(text: string) {
  try {
    const parsed = LockSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : undefined;
  } catch {
    // A holder that has not finished writing leaves no valid JSON yet.
  }
}

/** Milliseconds since `file` last changed, or nothing when it is gone. */
async function getAge(file: string) {
  try {
    const stats = await stat(file);

    return Date.now() - stats.mtimeMs;
  } catch {
    // Released in the meantime.
  }
}

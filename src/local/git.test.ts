import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import path from "node:path";

import { withLocalLock } from "#local/git.ts";
import { git } from "#test/conformance/source-fixture.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";

/** A Git work tree and a local scope in it. */
async function createScope() {
  const repository = await createTempDir();
  await git(repository, ["init", "--quiet"]);

  return { kind: "project", local: { repository }, root: repository } as const;
}

/** The ID of a process that has exited. */
function getExitedPid() {
  const child = spawnSync(process.execPath, ["--version"]);

  return child.pid;
}

test("a lock left by an exited run is broken, and the lock is gone after the step", async () => {
  const scope = await createScope();
  const lock = path.join(scope.root, ".git/agentsrc/local.lock");
  const stale = { host: hostname(), pid: getExitedPid(), token: "stale" };
  await writeFiles(scope.root, { ".git/agentsrc/local.lock": JSON.stringify(stale) });

  const held = await withLocalLock(scope, () =>
    readFileText(scope.root, ".git/agentsrc/local.lock")
  );

  expect(JSON.parse(held)).toMatchObject({ host: hostname(), pid: process.pid });
  await expect(Bun.file(lock).exists()).resolves.toBe(false);
});

test("steps of one run that nest share the lock instead of waiting for themselves", async () => {
  const scope = await createScope();
  const readHolder = async () => await readFileText(scope.root, ".git/agentsrc/local.lock");

  const holders = await withLocalLock(scope, async () => {
    const outer = await readHolder();
    const inner = await withLocalLock(scope, readHolder);

    return [outer, inner];
  });

  expect(holders[1]).toBe(holders[0]);
});

test("concurrent steps run one at a time", async () => {
  const scope = await createScope();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completed: Array<number> = [];
  let active = 0;
  let most = 0;

  const steps = [1, 2, 3].map((id) =>
    withLocalLock(scope, async () => {
      active += 1;
      most = Math.max(most, active);
      entered.resolve();
      await release.promise;
      await readFileText(scope.root, ".git/agentsrc/local.lock");
      completed.push(id);
      active -= 1;
    })
  );

  const finished = Promise.all(steps);
  try {
    await Promise.race([entered.promise, finished]);
    expect(await Bun.file(path.join(scope.root, ".git/agentsrc/local.lock")).exists()).toBe(true);
  } finally {
    release.resolve();
  }
  await finished;
  expect(completed.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
  expect(most).toBe(1);
});

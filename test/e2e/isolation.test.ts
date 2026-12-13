import { expect, test } from "bun:test";
import { realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { cliInvocation, createSandbox } from "#test/support/cli.ts";
import { TestRoot } from "#test/support/temp.ts";
import { driveTerminal } from "#test/support/terminal.ts";

test("the runner uses disposable checkout, home and temp directories without provider overrides", () => {
  const work = path.dirname(process.cwd());
  expect(path.basename(process.cwd())).toBe("repo");
  expect(homedir()).toBe(path.join(work, "home"));
  expect(tmpdir()).toBe(path.join(work, "tmp"));

  for (const name of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "T3_HOME",
    "PI_CODING_AGENT_DIR",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "GIT_DIR",
  ]) {
    expect(process.env[name]).toBeUndefined();
  }
});

test("a CLI cwd cannot escape into a sibling project through a directory link", async () => {
  const sandbox = await createSandbox();
  const sibling = await createSandbox();
  const link = path.join(sandbox.project, "outside");
  await symlink(sibling.project, link, "junction");
  await expect(sandbox.agentsIn(link, ["--version"])).rejects.toThrow("outside the sandbox");
});

const PosixTest = test.skipIf(process.platform === "win32");

PosixTest(
  "the filesystem denies transient and linked writes outside the writable tree",
  async () => {
    // The launcher creates this decoy in its disposable outer directory, outside the writable mount.
    const canary = path.join(TestRoot, "canary");
    const sandbox = await createSandbox();
    const link = path.join(sandbox.project, ".mcp.json");
    await symlink(canary, link);
    expect(await Bun.file(link).text()).toBe("untouched");

    const denied = { code: process.platform === "linux" ? "EROFS" : "EPERM" };
    await expect(writeFile(link, "overwrite")).rejects.toMatchObject(denied);
    await expect(writeFile(path.join(TestRoot, ".mcp.json"), "create")).rejects.toMatchObject(
      denied
    );
    await expect(rename(canary, path.join(TestRoot, "moved"))).rejects.toMatchObject(denied);
    await expect(unlink(canary)).rejects.toMatchObject(denied);
  }
);

PosixTest(
  "the terminal child uses the fixture cwd and home and inherits write restrictions",
  async () => {
    const sandbox = await createSandbox();
    const invocation = await cliInvocation(sandbox.home, sandbox.project, []);

    const result = await driveTerminal({
      ...invocation,
      command: [
        "node",
        "-e",
        `
      const fs = require("node:fs");
      console.log(JSON.stringify([process.cwd(), require("node:os").homedir(), process.env.TMPDIR]));
      try {
        fs.writeFileSync(process.argv[1], "unexpected");
      } catch (error) {
        if (["EPERM", "EROFS"].includes(error.code)) process.exit(0);
      }
      process.exit(1);
    `,
        path.join(TestRoot, "canary"),
      ],
      answers: [],
    });

    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output)).toEqual([
      await realpath(sandbox.project),
      sandbox.home,
      sandbox.home,
    ]);
  }
);

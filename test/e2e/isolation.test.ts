import { expect, it } from "bun:test";
import { realpath, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { cliInvocation, createSandbox } from "#test/support/cli.ts";
import { driveTerminal } from "#test/support/terminal.ts";

it("runs the suite in a temporary checkout with its own home and temp directory", () => {
  const root = path.dirname(process.cwd());

  expect(path.basename(process.cwd())).toBe("repo");
  expect(homedir()).toBe(path.join(root, "home"));
  expect(tmpdir()).toBe(path.join(root, "tmp"));
});

it("rejects a working directory linked to a sibling project", async () => {
  const sandbox = await createSandbox();
  const sibling = await createSandbox();
  const link = path.join(sandbox.project, "outside");
  await symlink(sibling.project, link, "junction");

  await expect(sandbox.agentsIn(link, ["--version"])).rejects.toEqual(
    new Error("CLI working directory is outside the sandbox.")
  );
});

it.skipIf(process.platform === "win32")(
  "runs terminal children in the fixture project and home",
  async () => {
    const sandbox = await createSandbox();
    const invocation = await cliInvocation(sandbox.home, sandbox.project, []);

    const result = await driveTerminal({
      ...invocation,
      command: [
        "node",
        "-e",
        `const { homedir, tmpdir } = require("node:os");
       console.log(JSON.stringify({ cwd: process.cwd(), home: homedir(), temp: tmpdir() }));`,
      ],
      answers: [],
    });

    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output)).toEqual({
      cwd: await realpath(sandbox.project),
      home: sandbox.home,
      temp: sandbox.home,
    });
  }
);

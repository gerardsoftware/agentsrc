import { beforeAll, expect, test } from "bun:test";

import { buildCli, createSandbox } from "#test/support/cli.ts";
import { writeFiles } from "#test/support/temp.ts";

beforeAll(buildCli);

test("guide shows the core guide and reference names without loading the project", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".agents/agents.toml": "[" });
  const result = await sandbox.agents(["guide"]);
  expect(result.code).toBe(0);
  expect(result.stdout.startsWith("# agentsrc\n")).toBe(true);
  expect(result.stdout).toContain("arc guide <name>");
  expect(result.stdout).not.toContain("## Files and Ownership");
  expect(result.stdout).not.toContain("post-checkout");

  for (const name of ["setup", "skills", "mcp", "configuration", "ci", "usage"]) {
    expect(result.stdout).toContain(`- \`${name}\``);
  }
});

test.each([
  ["setup", "post-checkout"],
  ["skills", "## Files and Ownership"],
  ["mcp", "arc mcp add"],
  ["configuration", ".agents/agents.toml"],
  ["ci", "--frozen-lockfile"],
  ["usage", "arc usage reset"],
])("guide %s reads the bundled reference directly", async (name, example) => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["guide", name]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(example);
  expect(result.stdout).not.toMatch(/\]\((?!https?:\/\/)/u);
  expect(result.stdout).not.toContain("arc guide <name>");
});

test("guide returns the requested reference as JSON", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["guide", "skills", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    name: "skills",
    content: expect.stringContaining("arc skills add"),
  });
});

test.each(["unknown", "--all"])(
  "guide rejects %s without printing a reference",
  async (argument) => {
    const sandbox = await createSandbox();
    const result = await sandbox.agents(["guide", argument, "--json"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ errors: [expect.stringContaining(argument)] });
  }
);

test("guide suggests a misspelled flag on stderr when JSON is disabled", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["guide", "--json", "--no-json", "--jsn"]);

  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain('Did you mean "--json"?');
});

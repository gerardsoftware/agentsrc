import { beforeAll, expect, test } from "bun:test";

import { buildCli, createSandbox } from "#test/support/cli.ts";
import { writeFiles } from "#test/support/temp.ts";

beforeAll(buildCli);

test("usage needs no manifest and reports missing logins in valid JSON", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["usage", "codex", "--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    providers: [],
    errors: [{ provider: "codex", message: "Sign in with the codex CLI first." }],
  });
  expect(result.stderr).toBe("");
});

test("unknown usage providers and malformed reset retry keys are usage errors", async () => {
  const sandbox = await createSandbox();
  const unknown = await sandbox.agents(["usage", "unknown"]);
  expect(unknown.code).toBe(2);

  await writeFiles(sandbox.home, {
    ".codex/auth.json": JSON.stringify({ tokens: { access_token: "test-token" } }),
  });

  const malformed = await sandbox.agents([
    "usage",
    "reset",
    "codex",
    "--credit",
    "credit",
    "--request-id",
    "bad/key",
    "--yes",
  ]);

  expect(malformed.code).toBe(2);
});

test("malformed credentials cannot leak tokens through error output", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.home, {
    ".codex/auth.json": JSON.stringify({
      tokens: { access_token: { secret: "never-print-this" } },
    }),
  });

  const result = await sandbox.agents(["usage", "reset", "codex", "--credit", "credit", "--yes"]);

  expect(result.code).toBe(1);
  expect(`${result.stdout}${result.stderr}`).not.toContain("never-print-this");
  expect(result.stderr).toContain("Sign in");
});

test("usage without a harness returns only detected harnesses", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["usage", "--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    providers: [],
    errors: [{ provider: null, message: expect.stringContaining("No signed-in agents") }],
  });
  expect(result.stderr).toBe("");
});

test("reset selection requires a terminal when no harness is supplied", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["usage", "reset", "--next", "--yes"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("pass a harness name");
});

test("--next does not spend a reset in scripts without --yes", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.home, {
    ".codex/auth.json": JSON.stringify({ tokens: { access_token: "fake-token" } }),
  });
  const result = await sandbox.agents(["usage", "reset", "codex", "--next"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("confirmation");
  expect(result.stderr).not.toContain("Request ID");
});

test("invalid reset options and unsupported agents fail before login", async () => {
  const sandbox = await createSandbox();

  const invalid = await sandbox.agents([
    "usage",
    "reset",
    "codex",
    "--credit",
    "one",
    "--next",
    "--yes",
    "--json",
  ]);

  expect(invalid.code).toBe(2);
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    success: false,
    errors: [expect.stringContaining("--next or --credit")],
  });
  const unsupported = await sandbox.agents(["usage", "reset", "opencode", "--next", "--yes"]);
  expect(unsupported.code).toBe(2);
  expect(unsupported.stderr).toContain("doesn’t support claiming");
});

test("usage errors give scripts a JSON result for invalid harnesses and missing logins", async () => {
  const sandbox = await createSandbox();
  const invalid = await sandbox.agents(["usage", "invalid", "--json"]);
  expect(invalid.code).toBe(2);
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    providers: [],
    errors: [{ message: expect.stringContaining("unavailable") }],
  });
  const missing = await sandbox.agents(["usage", "reset", "codex", "--next", "--yes", "--json"]);
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({
    success: false,
    requestId: null,
    errors: [expect.stringContaining("Sign in")],
  });
});

test.each([
  { args: ["usage", "reset", "--json", "--unknown"] },
  { args: ["usage", "--json", "reset", "--unknown"] },
])("reset parser errors preserve their JSON shape with %o", async ({ args }) => {
  const sandbox = await createSandbox();
  const invalid = await sandbox.agents([...args]);
  expect(invalid.code).toBe(2);
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    success: false,
    outcome: "error",
    requestId: null,
    errors: [expect.stringContaining("unknown")],
  });
});

test.each([
  { args: ["sync", "--dry-run"], dryRun: true },
  { args: ["skills", "update"], dryRun: false },
  { args: ["mcp", "add", "--dry-run", "--no-dry-run"], dryRun: false },
])("parser errors retain the mutation report for %o", async ({ args, dryRun }) => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents([...args, "--json", "--unknown"]);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.stdout)).toEqual({
    dryRun,
    changes: [],
    warnings: [],
    errors: [expect.stringContaining("unknown")],
  });
});

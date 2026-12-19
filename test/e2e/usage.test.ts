import { beforeAll, expect, test } from "bun:test";

import { buildCli, createSandbox } from "#test/support/cli.ts";
import { stub } from "#test/support/stub.ts";
import { writeFiles } from "#test/support/temp.ts";

beforeAll(buildCli);

test.each(["codex", "claude", "opencode"])(
  "usage %s needs no manifest and reports a missing login in valid JSON",
  async (provider) => {
    const sandbox = await createSandbox();
    // Prevent Claude from consulting the macOS keychain for a missing credentials file.
    if (provider === "claude") {
      await writeFiles(sandbox.home, { ".claude/.credentials.json": "{}" });
    }

    const env =
      provider === "opencode" ? await stub(sandbox, "opencode", 'console.log("[]");') : {};
    const result = await sandbox.agents(["usage", provider, "--json"], env);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      providers: [],
      errors: [{ provider, message: `Sign in with the ${provider} CLI first.` }],
    });
    expect(result.stderr).toBe("");
  }
);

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

test("usage reports no signed-in agents for an empty home", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["usage", "--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    providers: [],
    errors: [{ provider: null, message: expect.stringContaining("No signed-in agents") }],
  });
  expect(result.stderr).toBe("");
});

test("usage discovers only installed harnesses and resolves explicit CLI aliases", async () => {
  const sandbox = await createSandbox([".gemini/antigravity"]);
  const agy = {
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [{ id: "gemini", window: "5h", remaining_fraction: 0.75 }],
          },
        ],
      },
    },
  };
  const omp = {
    reports: [
      {
        provider: "anthropic",
        limits: [{ id: "5h", label: "Claude", amount: { usedFraction: 0.6, unit: "percent" } }],
      },
    ],
  };

  const env = await stub(sandbox, "agy", `console.log(JSON.stringify(${JSON.stringify(agy)}));`);
  await stub(sandbox, "omp", `console.log(JSON.stringify(${JSON.stringify(omp)}));`);

  const detected = await sandbox.agents(["usage", "--json"], env);
  expect(detected.code, detected.stderr).toBe(0);
  expect(JSON.parse(detected.stdout)).toEqual({
    providers: [expect.objectContaining({ provider: "antigravity" })],
    errors: [],
  });

  const byName = await sandbox.agents(["usage", "agy", "--json"], env);
  expect(byName.code, byName.stderr).toBe(0);
  expect(JSON.parse(byName.stdout)).toEqual({
    providers: [expect.objectContaining({ provider: "antigravity" })],
    errors: [],
  });

  const explicit = await sandbox.agents(["usage", "omp", "--json"], env);
  expect(explicit.code, explicit.stderr).toBe(0);
  expect(JSON.parse(explicit.stdout)).toEqual({
    providers: [expect.objectContaining({ provider: "oh-my-pi" })],
    errors: [],
  });
});

test.each(["pi", "t3code"])("usage rejects the unsupported harness %s", async (name) => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["usage", name, "--json"]);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.stdout)).toEqual({
    providers: [],
    errors: [{ provider: name, message: expect.stringContaining("unavailable") }],
  });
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
  { args: ["mcp", "unknown", "--dry-run"], dryRun: true },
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

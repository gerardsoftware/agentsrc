import { afterEach, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import path from "node:path";

import { Antigravity } from "#harness/adapters/antigravity/index.ts";
import { ClaudeCode } from "#harness/adapters/claude-code/index.ts";
import { Codex } from "#harness/adapters/codex/index.ts";
import { OpenCode } from "#harness/adapters/opencode/index.ts";
import type { Scope } from "#scope.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";

const HostPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = HostPath;
});

async function putStub(dir: string, name: string, body: string) {
  const file = path.join(dir, name);
  await writeFiles(dir, { [name]: `#!/usr/bin/env node\n${body}\n` });
  await chmod(file, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${HostPath ?? ""}`;
}

test("ClaudeCode.mcp.auth.status parses connected, needs-auth, pending-approval, and failed lines", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "claude",
    `
    process.stdout.write([
      "Checking MCP server health...",
      "",
      "linear: https://mcp.linear.app/mcp (HTTP) - \\x1b[32m✓ Connected\\x1b[0m",
      "notion: https://mcp.notion.com/mcp (HTTP) - \\x1b[33m! Needs authentication\\x1b[0m",
      "sentry: https://mcp.sentry.dev/mcp (HTTP) - ⏸ Pending approval",
      "broken: https://broken.test/mcp (HTTP) - ✗ Failed to connect",
    ].join("\\n") + "\\n");
    `
  );

  const { auth } = ClaudeCode.mcp;
  expect(auth).toBeDefined();

  const result = await auth?.status(scope, ["linear", "notion", "sentry", "broken", "missing"]);

  expect(result).toEqual({
    linear: { state: "authenticated" },
    notion: { state: "needs-auth" },
    sentry: { state: "pending-approval" },
    broken: { state: "error", detail: "Failed to connect" },
  });
});

test("ClaudeCode.mcp.auth.login forwards --no-browser and server name", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const log = path.join(root, "args.json");
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "claude",
    `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
    `
  );

  await ClaudeCode.mcp.auth?.login(scope, "linear", { noBrowser: true });

  expect(JSON.parse(await readFileText(root, "args.json"))).toEqual([
    "mcp",
    "login",
    "--no-browser",
    "linear",
  ]);
});

test("Codex.mcp.auth.status maps auth_status values from codex mcp list --json", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "codex",
    `
    process.stdout.write(JSON.stringify([
      { name: "linear", enabled: true, auth_status: "o_auth", transport: { url: "https://mcp.linear.app/mcp" } },
      { name: "github", enabled: true, auth_status: "bearer_token" },
      { name: "notion", enabled: true, auth_status: "not_logged_in" },
      { name: "local", enabled: true, auth_status: "unsupported" },
    ]));
    `
  );

  const { auth } = Codex.mcp;
  expect(auth).toBeDefined();

  const result = await auth?.status(scope, ["linear", "github", "notion", "local"]);

  expect(result).toEqual({
    linear: { state: "authenticated", url: "https://mcp.linear.app/mcp" },
    github: { state: "authenticated" },
    notion: { state: "needs-auth" },
    local: { state: "unsupported", detail: "Auth unsupported" },
  });
});

test("Codex.mcp.auth.login forwards --no-browser and server name", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const log = path.join(root, "args.json");
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "codex",
    `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
    `
  );

  await Codex.mcp.auth?.login(scope, "notion", { noBrowser: true });

  expect(JSON.parse(await readFileText(root, "args.json"))).toEqual([
    "mcp",
    "login",
    "--no-browser",
    "notion",
  ]);
});

test("OpenCode.mcp.auth.status parses connected, needs_auth, needs_client_registration, and failed lines", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "opencode",
    `
    if (process.argv[2] === "--version") {
      process.stdout.write("2.4.4\\n");
      process.exit(0);
    }
    process.stdout.write([
      "\\x1b[32m✓\\x1b[0m linear   connected",
      "⚠ notion  needs authentication",
      "○ sentry   needs_client_registration",
      "✗ broken   failed: Socket is not connected",
    ].join("\\n") + "\\n");
    `
  );

  const { auth } = OpenCode.mcp;
  expect(auth).toBeDefined();

  const result = await auth?.status(scope, ["linear", "notion", "sentry", "broken"]);

  expect(result).toEqual({
    linear: { state: "authenticated" },
    notion: { state: "needs-auth" },
    sentry: { state: "needs-auth", detail: "Needs client registration" },
    broken: { state: "error", detail: "failed: Socket is not connected" },
  });
});

test("OpenCode.mcp.auth.login runs opencode mcp auth <name>", async () => {
  const root = await createTempDir();
  const bin = await createTempDir();
  const log = path.join(root, "args.json");
  const scope: Scope = { kind: "project", root };

  await putStub(
    bin,
    "opencode",
    `
    const fs = require("node:fs");
    if (process.argv[2] === "--version") {
      process.stdout.write("2.4.4\\n");
      process.exit(0);
    }
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
    `
  );

  await OpenCode.mcp.auth?.login(scope, "notion", {});

  expect(JSON.parse(await readFileText(root, "args.json"))).toEqual(["mcp", "auth", "notion"]);
});

test("Antigravity advertises a manual auth hint and no CLI auth handler", () => {
  expect(Antigravity.mcp.auth).toBeUndefined();
  expect(Antigravity.mcp.manualAuthHint).toContain("/mcp");
});

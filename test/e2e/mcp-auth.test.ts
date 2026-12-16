import { beforeAll, expect, test } from "bun:test";
import path from "node:path";

import { buildCli, createSandbox } from "#test/support/cli.ts";
import { stub } from "#test/support/stub.ts";
import { writeFiles } from "#test/support/temp.ts";

beforeAll(async () => {
  await buildCli();
});

const Manifest = `agents = ["claude-code", "codex", "opencode", "antigravity"]

[mcp.linear]
url = "https://mcp.linear.app/mcp"

[mcp.static-api]
url = "https://api.example.com/mcp"
headers = { Authorization = "Bearer static-token" }

[mcp.local-db]
command = "node"
args = ["./db.js"]
`;

async function setupProject(options?: {
  claudeStatus?: string;
  codexStatus?: string;
  codexUrl?: string;
  codexListOutput?: string;
  failCodexList?: boolean;
  opencodeStatus?: string;
  failCodexLogin?: boolean;
  recordLoginExit?: boolean;
}) {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": Manifest,
    ".mcp.json": JSON.stringify({
      mcpServers: {
        linear: { type: "http", url: "https://mcp.linear.app/mcp" },
      },
    }),
    ".codex/config.toml": `[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n`,
    "opencode.json": JSON.stringify({
      mcp: {
        servers: {
          linear: { type: "remote", url: "https://mcp.linear.app/mcp" },
        },
      },
    }),
    ".agents/mcp_config.json": JSON.stringify({
      mcpServers: {
        linear: { serverUrl: "https://mcp.linear.app/mcp" },
      },
    }),
  });

  const logFile = path.join(sandbox.home, "login-calls.jsonl");

  const recordExit = options?.recordLoginExit
    ? `
    process.once("exit", () => {
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ finished: cli }) + "\\n");
    });
  `
    : "";

  const claudeLine =
    options?.claudeStatus ?? "linear: https://mcp.linear.app/mcp (HTTP) - ✓ Connected";

  const codexAuthStatus = options?.codexStatus ?? "not_logged_in";
  const opencodeLine = options?.opencodeStatus ?? "⚠ linear  needs authentication";

  const claudeEnv = await stub(
    sandbox,
    "claude",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "mcp" && args[1] === "list") {
      process.stdout.write(${JSON.stringify(`${claudeLine}\n`)});
      process.exit(0);
    }
    if (args[0] === "mcp" && args[1] === "login") {
      const cli = "claude";
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cli, args }) + "\\n");
      ${recordExit}
      process.exit(0);
    }
    `
  );

  await stub(
    sandbox,
    "codex",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "mcp" && args[1] === "list") {
      ${
        options?.failCodexList
          ? String.raw`process.stderr.write("codex unavailable\n"); process.exit(1);`
          : `process.stdout.write(${JSON.stringify(
              options?.codexListOutput ??
                JSON.stringify([
                  {
                    name: "linear",
                    enabled: true,
                    auth_status: codexAuthStatus,
                    transport: { url: options?.codexUrl ?? "https://mcp.linear.app/mcp" },
                  },
                ])
            )}); process.exit(0);`
      }
    }
    if (args[0] === "mcp" && args[1] === "login") {
      const cli = "codex";
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cli, args }) + "\\n");
      ${recordExit}
      ${options?.failCodexLogin ? String.raw`process.stderr.write("login refused\n"); process.exit(1);` : "process.exit(0);"}
    }
    `
  );

  await stub(
    sandbox,
    "opencode",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "--version") {
      process.stdout.write("2.4.4\\n");
      process.exit(0);
    }
    if (args[0] === "mcp" && args[1] === "list") {
      process.stdout.write(${JSON.stringify(`${opencodeLine}\n`)});
      process.exit(0);
    }
    if (args[0] === "mcp" && args[1] === "auth") {
      const cli = "opencode";
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cli, args }) + "\\n");
      ${recordExit}
      process.exit(0);
    }
    `
  );

  return { sandbox, env: claudeEnv, logFile };
}

async function readLoginCalls(sandboxHome: string) {
  const log = Bun.file(path.join(sandboxHome, "login-calls.jsonl"));

  if (!(await log.exists())) {
    return [];
  }

  const calls = Bun.JSONL.parseChunk(await log.text());
  expect(calls.done).toBe(true);

  return calls.values;
}

test("mcp auth --status reports per-harness states without starting logins", async () => {
  const { sandbox, env } = await setupProject();

  const plain = await sandbox.agents(["mcp", "auth", "--status"], env);
  expect(plain.code).toBe(0);
  expect(plain.stderr).toContain("Needs authentication");
  expect(await readLoginCalls(sandbox.home)).toEqual([]);

  const result = await sandbox.agents(["mcp", "auth", "--status", "--json"], env);
  expect(await readLoginCalls(sandbox.home)).toEqual([]);

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    dryRun: false,
    servers: [
      {
        name: "linear",
        url: "https://mcp.linear.app/mcp",
        harnesses: [
          { harness: "claude-code", state: "authenticated" },
          { harness: "codex", state: "needs-auth" },
          { harness: "opencode", state: "needs-auth" },
          {
            harness: "antigravity",
            state: "manual",
            hint: "Run `agy` and use `/mcp` → Authenticate, or authenticate in the Antigravity app.",
          },
        ],
      },
    ],
  });
});

test("mcp auth skips already-authenticated harnesses and logs into remaining harnesses sequentially", async () => {
  const { sandbox, env, logFile } = await setupProject({ recordLoginExit: true });
  await stub(
    sandbox,
    "agy",
    `
    require("node:fs").appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cli: "agy", args: process.argv.slice(2) }) + "\\n");
  `
  );

  const result = await sandbox.agents(["mcp", "auth"], env);

  expect(result.code).toBe(0);
  expect(await readLoginCalls(sandbox.home)).toEqual([
    { cli: "codex", args: ["mcp", "login", "linear"] },
    { finished: "codex" },
    { cli: "opencode", args: ["mcp", "auth", "linear"] },
    { finished: "opencode" },
  ]);
  expect(result.stderr).toContain("Antigravity");
  expect(result.stderr).toContain("/mcp");
});

test("mcp auth --force --no-browser re-authenticates all supported harnesses and forwards --no-browser where supported", async () => {
  const { sandbox, env } = await setupProject();

  const result = await sandbox.agents(["mcp", "auth", "--force", "--no-browser"], env);

  expect(result.code).toBe(0);
  expect(await readLoginCalls(sandbox.home)).toEqual([
    { cli: "claude", args: ["mcp", "login", "--no-browser", "linear"] },
    { cli: "codex", args: ["mcp", "login", "--no-browser", "linear"] },
    { cli: "opencode", args: ["mcp", "auth", "linear"] },
  ]);
  expect(result.stderr).toContain("does not support `--no-browser`");
});

test("mcp auth --dry-run does not invoke any login CLI", async () => {
  const { sandbox, env } = await setupProject();

  const result = await sandbox.agents(["mcp", "auth", "--dry-run"], env);

  expect(result.code).toBe(0);
  expect(await readLoginCalls(sandbox.home)).toEqual([]);
  expect(result.stderr).toContain("Would authenticate linear on Codex");
  expect(result.stderr).toContain("Would authenticate linear on OpenCode");
});

test("mcp auth continues past one failing harness and exits non-zero", async () => {
  const { sandbox, env } = await setupProject({ failCodexLogin: true });

  const result = await sandbox.agents(["mcp", "auth"], env);

  expect(result.code).toBe(1);
  expect(await readLoginCalls(sandbox.home)).toEqual([
    { cli: "codex", args: ["mcp", "login", "linear"] },
    { cli: "opencode", args: ["mcp", "auth", "linear"] },
  ]);
});

test("mcp auth --dry-run --json includes planned logins without invoking any login CLI", async () => {
  const { sandbox, env } = await setupProject();

  const result = await sandbox.agents(["mcp", "auth", "--dry-run", "--json"], env);

  expect(result.code).toBe(0);
  expect(await readLoginCalls(sandbox.home)).toEqual([]);
  expect(JSON.parse(result.stdout).planned).toEqual([
    { harness: "codex", server: "linear" },
    { harness: "opencode", server: "linear" },
  ]);
});

test("mcp auth skips unsupported, outdated-URL, not-installed, and pending-approval harnesses", async () => {
  const { sandbox, env } = await setupProject({
    claudeStatus: "linear: https://mcp.linear.app/mcp (HTTP) - ⏸ Pending approval",
    codexStatus: "unsupported",
  });

  // Change OpenCode's installed URL so it differs from the manifest.
  await writeFiles(sandbox.project, {
    "opencode.json": JSON.stringify({
      mcp: { servers: { linear: { type: "remote", url: "https://old.linear.app/mcp" } } },
    }),
  });

  const result = await sandbox.agents(["mcp", "auth"], env);

  expect(result.code).toBe(0);
  expect(await readLoginCalls(sandbox.home)).toEqual([]);
  expect(result.stderr).toContain("Pending approval");
  expect(result.stderr).toContain("Auth unsupported");
  expect(result.stderr).toContain("Installed URL differs from manifest");
  expect(result.stderr).toContain("No CLI logins are scheduled.");
});

test("mcp auth --dry-run --json includes empty planned list when no remote servers are eligible", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `agents = ["codex"]\n\n[mcp.local-db]\ncommand = "node"\n`,
  });

  const result = await sandbox.agents(["mcp", "auth", "--dry-run", "--json"]);

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    dryRun: true,
    planned: [],
    servers: [],
  });
});

test("mcp auth rejects Codex status and skips --force login when active Codex URL differs from manifest", async () => {
  const { sandbox, env } = await setupProject({
    codexStatus: "o_auth",
    codexUrl: "https://user-level.example.com/mcp",
  });

  const result = await sandbox.agents(
    ["mcp", "auth", "-a", "codex", "--force", "--dry-run", "--json"],
    env
  );

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    dryRun: true,
    planned: [],
    servers: [
      {
        name: "linear",
        url: "https://mcp.linear.app/mcp",
        harnesses: [
          {
            harness: "codex",
            state: "not-installed",
            detail: "Active CLI server URL differs from manifest",
            hint: "Ensure this project is trusted in Codex and run `arc mcp install`.",
          },
        ],
      },
    ],
  });
});

test("mcp auth skips Codex login even with --force when Codex omits the server or status fails", async () => {
  const omitted = await setupProject({ codexListOutput: "[]" });

  const omittedResult = await omitted.sandbox.agents(
    ["mcp", "auth", "-a", "codex", "--force", "--dry-run", "--json"],
    omitted.env
  );

  expect(omittedResult.code).toBe(0);
  expect(JSON.parse(omittedResult.stdout)).toEqual({
    dryRun: true,
    planned: [],
    servers: [
      {
        name: "linear",
        url: "https://mcp.linear.app/mcp",
        harnesses: [
          {
            harness: "codex",
            state: "not-installed",
            detail: "Not active in Codex CLI",
            hint: "Ensure this project is trusted in Codex and run `arc mcp install`.",
          },
        ],
      },
    ],
  });

  const failed = await setupProject({ failCodexList: true });

  const failedResult = await failed.sandbox.agents(
    ["mcp", "auth", "-a", "codex", "--force", "--dry-run", "--json"],
    failed.env
  );

  expect(failedResult.code).toBe(0);
  expect(JSON.parse(failedResult.stdout).planned).toEqual([]);
  expect(JSON.parse(failedResult.stdout).servers[0].harnesses[0].state).toBe("unknown");
});

test("mcp auth rejects unknown server names and --json without --status or --dry-run", async () => {
  const { sandbox, env } = await setupProject();

  const unknown = await sandbox.agents(["mcp", "auth", "nonexistent"], env);
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain("Unknown MCP server: nonexistent");

  const badJson = await sandbox.agents(["mcp", "auth", "--json"], env);
  expect(badJson.code).toBe(2);
  expect(badJson.stderr).toContain("`--json` can only be used with `--status` or `--dry-run`");
});

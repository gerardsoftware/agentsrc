import { beforeAll, expect, test } from "bun:test";
import path from "node:path";

import { buildCli, cliInvocation, createSandbox } from "#test/support/cli.ts";
import { serveRegistry } from "#test/support/registry.ts";
import { readFileText, writeFiles } from "#test/support/temp.ts";
import { driveTerminal } from "#test/support/terminal.ts";

const TerminalTest = test.skipIf(process.platform === "win32");

beforeAll(buildCli);

TerminalTest(
  "a terminal add leaves the home manifest and Claude configuration untouched",
  async () => {
    const sandbox = await createSandbox();
    const manifest = 'agents = ["claude-code"]\n';
    const config = '{"mcpServers":{"existing":{"command":"keep"}}}\n';
    await writeFiles(sandbox.home, { ".agents/agents.toml": manifest, ".mcp.json": config });

    const args = [
      "mcp",
      "add",
      "--name",
      "tracker",
      "-a",
      "claude-code",
      "--",
      "https://example.test/mcp",
    ];

    const result = await driveTerminal({
      ...(await cliInvocation(sandbox.home, sandbox.project, args)),
      answers: [],
    });

    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(await readFileText(sandbox.project, ".mcp.json"))).toEqual({
      mcpServers: { tracker: { type: "http", url: "https://example.test/mcp" } },
    });
    expect(await readFileText(sandbox.home, ".agents/agents.toml")).toBe(manifest);
    expect(await readFileText(sandbox.home, ".mcp.json")).toBe(config);
  }
);

TerminalTest("a missing source can be entered interactively and keeps supplied flags", async () => {
  const result = await promptAdd(
    ["--name", "tracker", "-a", "claude-code"],
    [
      ["Server type", "\u001B[B\r"],
      ["Server URL", "https://example.test:${PORT}/mcp\r"],
    ]
  );

  expect(result.code).toBe(0);
  expect(await result.config()).toEqual({
    tracker: { type: "http", url: "https://example.test:${PORT}/mcp" },
  });
});

test.skipIf(process.platform === "win32").each([
  { source: ["npm:"], answers: [["npm package", "@example/tools-mcp@^1\r"]] },
  { source: ["--", "npm:@example/tools-mcp@^1"], answers: [] },
])("resolves the requested npm range with source $source", async ({ source, answers }) => {
  const registry = serveRegistry({
    "@example/tools-mcp": { latest: "2.0.0", versions: ["1.1.0", "2.0.0"] },
  });

  try {
    const result = await promptAdd(["-a", "claude-code", ...source], answers, {
      npm_config_registry: registry.url,
    });

    expect(result.code).toBe(0);
    expect(await result.config()).toEqual({
      tools: { args: ["-y", "@example/tools-mcp@1.1.0"], command: "npx" },
    });
  } finally {
    await registry.stop();
  }
});

TerminalTest(
  "a trailing separator asks for an executable and preserves argument boundaries",
  async () => {
    const result = await promptAdd(
      ["local-db", "-a", "claude-code", "--"],
      [
        ["Executable", "node\r"],
        ["Command arguments", '["./my server.js", "--port", "3000"]\r'],
      ]
    );

    expect(result.code).toBe(0);
    expect(await result.config()).toEqual({
      "local-db": { args: ["./my server.js", "--port", "3000"], command: "node" },
    });
  }
);

TerminalTest("a command without a name keeps its executable and arguments", async () => {
  const result = await promptAdd(
    ["-a", "claude-code", "--", "node", "./server.js"],
    [["Server name", "db\r"]]
  );

  expect(result.code).toBe(0);
  expect(await result.config()).toEqual({ db: { args: ["./server.js"], command: "node" } });
});

TerminalTest("a complete command installs without prompts in a terminal", async () => {
  const result = await promptAdd(
    ["db", "-a", "claude-code", "--", "node", "./server.js", "--", "x"],
    []
  );

  expect(result.code).toBe(0);
  expect(await result.config()).toEqual({
    db: { args: ["./server.js", "--", "x"], command: "node" },
  });
});

TerminalTest("a remote URL with no derived name asks only for a name", async () => {
  const result = await promptAdd(
    ["http://mcp", "-a", "claude-code"],
    [["Server name", "internal\r"]]
  );

  expect(result.code).toBe(0);
  expect(await result.config()).toEqual({ internal: { type: "http", url: "http://mcp" } });
});

TerminalTest("a malformed URL fails before asking for a server name", async () => {
  const result = await promptAdd(["https://[", "-a", "claude-code"], []);

  expect(result.code).toBe(2);
  expect(await result.manifest.exists()).toBe(false);
});

TerminalTest("an explicit URL after the separator stays a remote server", async () => {
  const result = await promptAdd(
    ["--name", "tracker", "-a", "claude-code", "--", "https://example.test/mcp"],
    []
  );

  expect(result.code).toBe(0);
  expect(await result.config()).toEqual({
    tracker: { type: "http", url: "https://example.test/mcp" },
  });
});

TerminalTest("cancelling after entering an executable leaves the manifest absent", async () => {
  const result = await promptAdd(
    ["local-db", "-a", "claude-code", "--"],
    [
      ["Executable", "node\r"],
      ["Command arguments", "\u0003"],
    ]
  );

  expect(result.code).toBe(0);
  expect(result.output).toContain("MCP add canceled.");
  expect(await result.manifest.exists()).toBe(false);
});

TerminalTest("--yes and CI skip prompts even with a terminal", async () => {
  const results = await Promise.all([promptAdd(["--yes"], []), promptAdd([], [], { CI: "1" })]);
  const manifestsExist = await Promise.all(results.map(({ manifest }) => manifest.exists()));

  expect(results.map(({ code }) => code)).toEqual([2, 2]);
  expect(manifestsExist).toEqual([false, false]);
});

test("a missing executable in a non-terminal fails before writing the manifest", async () => {
  const sandbox = await createSandbox();
  const result = await sandbox.agents(["mcp", "add", "local-db", "--"]);

  expect(result.code).toBe(2);
  expect(await Bun.file(path.join(sandbox.project, ".agents/agents.toml")).exists()).toBe(false);
});

async function promptAdd(
  args: string[],
  answers: readonly (readonly [string, string])[],
  env = {}
) {
  const sandbox = await createSandbox();

  const result = await driveTerminal({
    ...(await cliInvocation(sandbox.home, sandbox.project, ["mcp", "add", ...args], env)),
    answers,
  });

  expect(result.pending, result.output).toHaveLength(0);

  return {
    code: result.code,
    output: result.output,
    config: async () => JSON.parse(await readFileText(sandbox.project, ".mcp.json")).mcpServers,
    manifest: Bun.file(path.join(sandbox.project, ".agents/agents.toml")),
  };
}

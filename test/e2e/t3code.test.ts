import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";

import { z } from "zod";

import { buildCli, createSandbox } from "#test/support/cli.ts";
import { serveRegistry } from "#test/support/registry.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";

const ListRowsSchema = z.array(z.object({ name: z.string(), status: z.string() }));

const npmRegistry = serveRegistry({
  "@upstash/context7-mcp": { latest: "2.0.0", versions: ["1.0.0", "1.2.0", "2.0.0"] },
});

beforeAll(async () => {
  await buildCli();
});

afterAll(async () => {
  await npmRegistry.stop();
});

const SettingsFileSchema = z
  .object({
    mcpServers: z.record(z.string(), z.unknown()).default({}),
    theme: z.string().optional(),
  })
  .passthrough();

async function readSettings(t3Home: string) {
  return SettingsFileSchema.parse(JSON.parse(await readFileText(t3Home, "userdata/settings.json")));
}

test("global MCP installs preserve T3 Code servers from both manifests", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");

  const local = await sandbox.agents([
    "mcp",
    "add",
    "-g",
    "-l",
    "-a",
    "t3code",
    "mine",
    "--",
    "mine",
  ]);

  expect(local.code).toBe(0);
  await writeFiles(t3Home, { "userdata/settings.json": "{}\n" });
  const synced = await sandbox.agents(["sync", "-g"]);
  expect(synced.code).toBe(0);
  const restored = await readSettings(t3Home);
  expect(Object.keys(restored.mcpServers)).toEqual(["mine"]);

  await writeFiles(sandbox.home, {
    ".agents/agents.toml": 'agents = ["t3code"]\n[mcp.team]\ncommand = "team"\n',
  });

  const installed = await sandbox.agents(["mcp", "install", "-g"]);
  expect(installed.code).toBe(0);
  const both = await readSettings(t3Home);
  expect(Object.keys(both.mcpServers).toSorted()).toEqual(["mine", "team"]);

  const removed = await sandbox.agents(["mcp", "remove", "-g", "-l", "mine"]);
  expect(removed.code).toBe(0);
  const remaining = await readSettings(t3Home);
  expect(Object.keys(remaining.mcpServers)).toEqual(["team"]);
});

test("dry-run, install, repeat install, update preserving secrets, and removal work locally in settings.json", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");

  await writeFiles(t3Home, {
    "userdata/settings.json": `${JSON.stringify(
      {
        mcpServers: {
          manual: {
            enabled: true,
            transport: { args: ["hi"], command: "echo", env: [], type: "stdio" },
          },
        },
        theme: "dark",
      },
      undefined,
      2
    )}\n`,
  });

  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.context7]
package = "npm:@upstash/context7-mcp"
version = "^1"
env = { CONTEXT7_API_KEY = "\${CONTEXT7_API_KEY}" }

[mcp.linear]
url = "https://mcp.linear.app/mcp"
headers = { X-Team = "eng" }

[mcp.local-db]
command = "node"
args = ["./tools/db.js"]
`,
  });

  const env = { npm_config_registry: npmRegistry.url };

  // Dry-run leaves settings.json untouched.
  const beforeDryRun = await readFileText(t3Home, "userdata/settings.json");
  const dryRun = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code", "--dry-run"], env);
  expect(dryRun.code).toBe(0);
  expect(await readFileText(t3Home, "userdata/settings.json")).toBe(beforeDryRun);

  // Install writes canonical T3 entries and preserves unrelated settings and unmanaged servers.
  const install = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], env);
  expect(install.code).toBe(0);

  expect(await readSettings(t3Home)).toEqual({
    mcpServers: {
      context7: {
        enabled: true,
        transport: {
          args: ["-y", "@upstash/context7-mcp@1.2.0"],
          command: "npx",
          env: [{ name: "CONTEXT7_API_KEY", sensitive: false, value: "${CONTEXT7_API_KEY}" }],
          type: "stdio",
        },
      },
      linear: {
        enabled: true,
        transport: {
          headers: [{ name: "X-Team", sensitive: false, value: "eng" }],
          type: "http",
          url: "https://mcp.linear.app/mcp",
        },
      },
      "local-db": {
        enabled: true,
        transport: {
          args: ["./tools/db.js"],
          command: "node",
          env: [],
          type: "stdio",
        },
      },
      manual: {
        enabled: true,
        transport: { args: ["hi"], command: "echo", env: [], type: "stdio" },
      },
    },
    theme: "dark",
  });

  // Repeat install is idempotent.
  const afterInstall = await readFileText(t3Home, "userdata/settings.json");
  const repeat = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], env);
  expect(repeat.code).toBe(0);
  expect(await readFileText(t3Home, "userdata/settings.json")).toBe(afterInstall);

  // Simulate T3-managed secret, OAuth, and disabled toggle edited in T3 Code UI.
  const current = await readSettings(t3Home);

  await writeFiles(t3Home, {
    "userdata/settings.json": `${JSON.stringify(
      {
        ...current,
        mcpServers: {
          ...current.mcpServers,
          linear: {
            enabled: false,
            transport: {
              headers: [
                { name: "Authorization", sensitive: true, value: "", valueRedacted: true },
                { name: "X-Team", sensitive: false, value: "eng" },
              ],
              oauth: {
                clientId: "linear-client",
                clientSecret: { sensitive: true, value: "", valueRedacted: true },
              },
              type: "http",
              url: "https://mcp.linear.app/mcp",
            },
          },
        },
      },
      undefined,
      2
    )}\n`,
  });

  // List reports managed servers as ok and unmanaged server as untracked.
  const listed = await sandbox.agents(["mcp", "list", "-g", "-a", "t3code", "--json"], env);
  expect(listed.code).toBe(0);

  const rows = ListRowsSchema.parse(JSON.parse(listed.stdout));
  expect(rows.find((row) => row.name === "linear")?.status).toBe("ok");
  expect(rows.find((row) => row.name === "manual")?.status).toBe("untracked");

  // Update linear's header and drop local-db: sensitive secret, oauth, and enabled survive; manual survives.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.context7]
package = "npm:@upstash/context7-mcp"
version = "^1"
env = { CONTEXT7_API_KEY = "\${CONTEXT7_API_KEY}" }

[mcp.linear]
url = "https://mcp.linear.app/mcp"
headers = { X-Team = "platform" }
`,
  });

  const updated = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], env);
  expect(updated.code).toBe(0);

  const finalSettings = await readSettings(t3Home);
  const finalServers = finalSettings.mcpServers;

  expect(finalServers.linear).toEqual({
    enabled: false,
    transport: {
      headers: [
        { name: "Authorization", sensitive: true, value: "", valueRedacted: true },
        { name: "X-Team", sensitive: false, value: "platform" },
      ],
      oauth: {
        clientId: "linear-client",
        clientSecret: { sensitive: true, value: "", valueRedacted: true },
      },
      type: "http",
      url: "https://mcp.linear.app/mcp",
    },
  });
  expect(finalServers["local-db"]).toBeUndefined();
  expect(finalServers.manual).toEqual({
    enabled: true,
    transport: { args: ["hi"], command: "echo", env: [], type: "stdio" },
  });
});

test("an unmanaged T3 registration survives cleanup even when its name is owned in Codex, and clashes until --force", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");

  await writeFiles(t3Home, {
    "userdata/settings.json": `${JSON.stringify({
      mcpServers: {
        docs: {
          enabled: true,
          transport: { args: ["manual-docs.py"], command: "python3", env: [], type: "stdio" },
        },
      },
    })}\n`,
  });

  // First install `docs` into Codex only so `agents.lock` owns `docs`.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["codex"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const codexInstall = await sandbox.agents(["mcp", "install", "-g"]);
  expect(codexInstall.code).toBe(0);

  // Adding t3code to agents without --force reports a clash even though agents.lock has `docs`.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["codex", "t3code"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const clash = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(clash.code).toBe(1);
  expect(clash.stderr).toContain("t3code: docs");

  // Removing `docs` from the manifest and cleaning up T3 must NOT delete the unmanaged T3 server.
  await writeFiles(sandbox.home, { ".agents/agents.toml": `agents = ["codex"]\n` });
  const cleanup = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(cleanup.code).toBe(0);

  const afterCleanup = await readSettings(t3Home);
  expect(afterCleanup.mcpServers).toEqual({
    docs: {
      enabled: true,
      transport: { args: ["manual-docs.py"], command: "python3", env: [], type: "stdio" },
    },
  });

  // Adopting with --force replaces it and establishes ownership in T3.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["t3code"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const adopted = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code", "--force"]);
  expect(adopted.code).toBe(0);

  const afterAdopt = await readSettings(t3Home);
  expect(afterAdopt.mcpServers).toEqual({
    docs: {
      enabled: true,
      transport: { args: ["docs.js"], command: "node", env: [], type: "stdio" },
    },
  });
});

test("ownership is scoped per T3_HOME, project scope is rejected, and list reports unsupported entries", async () => {
  const sandbox = await createSandbox();
  const homeA = await createTempDir();
  const homeB = await createTempDir();

  await writeFiles(homeB, {
    "userdata/settings.json": `${JSON.stringify({
      mcpServers: {
        docs: {
          enabled: true,
          transport: { args: ["other-instance.py"], command: "python3", env: [], type: "stdio" },
        },
      },
    })}\n`,
  });

  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  // Install into T3_HOME A.
  const installA = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], {
    T3_HOME: homeA,
  });

  expect(installA.code).toBe(0);

  // Switching T3_HOME to B must treat B's existing `docs` as unmanaged (clash).
  const clashB = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], {
    T3_HOME: homeB,
  });

  expect(clashB.code).toBe(1);
  expect(clashB.stderr).toContain("t3code: docs");

  // Project manifest naming both codex and t3code succeeds when filtered to `-a codex`.
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `agents = ["codex", "t3code"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const projectCodex = await sandbox.agents(["mcp", "install", "-a", "codex"], {
    T3_HOME: homeA,
  });

  expect(projectCodex.code).toBe(0);

  // Project scope (without -g) is rejected when t3code is selected.
  const projectRun = await sandbox.agents(["mcp", "install", "-a", "t3code"], {
    T3_HOME: homeA,
  });

  expect(projectRun.code).toBe(1);
  expect(projectRun.stderr).toContain("global scope (-g)");

  // List reports unsupported SSE entry without failing.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.legacy]
url = "https://example.com/sse"
transport = "sse"

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const listed = await sandbox.agents(["mcp", "list", "-g", "-a", "t3code", "--json"], {
    T3_HOME: homeA,
  });

  expect(listed.code).toBe(0);

  const rows = ListRowsSchema.parse(JSON.parse(listed.stdout));
  expect(rows.find((row) => row.name === "legacy")?.status).toBe("unsupported");
  expect(rows.find((row) => row.name === "docs")?.status).toBe("ok");
});

test("T3-only install does not let unfiltered global install delete a manual Codex server, and keeps opted-in T3 servers", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");

  // Manual Codex server of the same name.
  await writeFiles(sandbox.home, {
    ".codex/config.toml": `[mcp_servers.docs]
command = "python3"
args = ["manual-codex.py"]
`,
    ".agents/agents.toml": `[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  // Install into T3 Code only (no `agents` in manifest).
  const t3Install = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(t3Install.code).toBe(0);

  // Filtering `agents = ["t3code"]` with `-a codex` (zero targets) must still keep `owned: false` so manual Codex survives.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["t3code"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const filteredZero = await sandbox.agents(["mcp", "install", "-g", "-a", "codex"]);
  expect(filteredZero.code).toBe(0);

  const unfiltered = await sandbox.agents(["mcp", "install", "-g"]);
  expect(unfiltered.code).toBe(0);
  expect(await readFileText(sandbox.home, ".codex/config.toml")).toContain("manual-codex.py");

  // Even without manifest `agents`, an unfiltered global install keeps an opted-in T3 server.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.docs]
command = "node"
args = ["docs-v2.js"]
`,
  });

  // Install into T3 with no `agents` and no Codex conflict by using a second server name.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.t3only]
command = "node"
args = ["v1.js"]
`,
  });

  const optInInstall = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(optInInstall.code).toBe(0);

  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `[mcp.t3only]
command = "node"
args = ["v2.js"]
`,
  });

  const unfilteredKeep = await sandbox.agents(["mcp", "install", "-g"]);
  expect(unfilteredKeep.code).toBe(0);

  const settings = await readSettings(t3Home);
  expect(settings.mcpServers.t3only).toEqual({
    enabled: true,
    transport: { args: ["v2.js"], command: "node", env: [], type: "stdio" },
  });
});

test("stale T3 ownership claims are released on remove, project remove preserves manifest, and flat snippet adoption preserves oauth", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");

  // 1. Install `docs` into T3, delete it manually in T3, then `arc mcp remove docs -g`.
  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["t3code"]

[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const firstInstall = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(firstInstall.code).toBe(0);

  // User deletes `docs` directly in T3 settings.json.
  await writeFiles(t3Home, { "userdata/settings.json": `{"mcpServers":{}}\n` });

  // Remove from manifest -> releases stale ownership claim.
  const removed = await sandbox.agents(["mcp", "remove", "docs", "-g", "-a", "t3code"]);
  expect(removed.code).toBe(0);

  // Later manual T3 registration with the same name must survive next global install.
  await writeFiles(t3Home, {
    "userdata/settings.json": `${JSON.stringify({
      mcpServers: {
        docs: {
          enabled: true,
          transport: { args: ["manual-later.py"], command: "python3", env: [], type: "stdio" },
        },
      },
    })}\n`,
  });

  const nextInstall = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"]);
  expect(nextInstall.code).toBe(0);

  const afterManual = await readSettings(t3Home);
  expect(afterManual.mcpServers.docs).toEqual({
    enabled: true,
    transport: { args: ["manual-later.py"], command: "python3", env: [], type: "stdio" },
  });

  // 2. Project-scope `arc mcp remove docs -a t3code` fails before editing `.agents/agents.toml`.
  const projectManifest = `[mcp.docs]\ncommand = "node"\nargs = ["docs.js"]\n`;
  await writeFiles(sandbox.project, { ".agents/agents.toml": projectManifest });

  const projectRemove = await sandbox.agents(["mcp", "remove", "docs", "-a", "t3code"]);
  expect(projectRemove.code).toBe(1);
  expect(projectRemove.stderr).toContain("global scope (-g)");
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(projectManifest);

  // 3. Adopting a disabled flat HTTP snippet with oauth via --force preserves enabled and oauth.
  await writeFiles(t3Home, {
    "userdata/settings.json": `${JSON.stringify({
      mcpServers: {
        linear: {
          enabled: false,
          headers: { "X-Team": "old" },
          oauth: { clientId: "flat-client", clientSecret: "flat-secret" },
          url: "https://mcp.linear.app/mcp",
        },
      },
    })}\n`,
  });

  await writeFiles(sandbox.home, {
    ".agents/agents.toml": `agents = ["t3code"]

[mcp.linear]
url = "https://mcp.linear.app/mcp"
headers = { X-Team = "new" }
`,
  });

  const adoptFlat = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code", "--force"]);
  expect(adoptFlat.code).toBe(0);

  const adoptedFlat = await readSettings(t3Home);
  expect(adoptedFlat.mcpServers.linear).toEqual({
    enabled: false,
    transport: {
      headers: [{ name: "X-Team", sensitive: false, value: "new" }],
      oauth: {
        clientId: "flat-client",
        clientSecret: { sensitive: true, value: "flat-secret" },
      },
      type: "http",
      url: "https://mcp.linear.app/mcp",
    },
  });
});

test("ownership store write failure rolls back settings.json", async () => {
  const sandbox = await createSandbox();
  const t3Home = path.join(sandbox.home, ".t3");
  const blockedState = path.join(sandbox.home, "blocked-state");

  // Create a regular file where XDG_STATE_HOME expects a directory so writing ownership fails.
  await writeFiles(sandbox.home, {
    "blocked-state": "not-a-dir",
    ".agents/agents.toml": `[mcp.docs]
command = "node"
args = ["docs.js"]
`,
  });

  const initialSettings = `{"theme":"dark"}\n`;
  await writeFiles(t3Home, { "userdata/settings.json": initialSettings });

  const failed = await sandbox.agents(["mcp", "install", "-g", "-a", "t3code"], {
    XDG_STATE_HOME: blockedState,
  });

  expect(failed.code).toBe(1);
  expect(await readFileText(t3Home, "userdata/settings.json")).toBe(initialSettings);
});

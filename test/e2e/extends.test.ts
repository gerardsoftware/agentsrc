import { afterAll, beforeAll, expect, test } from "bun:test";

import { buildCli, createSandbox, readMcpServers } from "#test/support/cli.ts";
import { readFileText, snapshotFiles, writeFiles } from "#test/support/temp.ts";

const Initial = `[mcp.team-db]\ncommand = "team-db"\n`;
const Updated = `[mcp.team-db]\ncommand = "team-db-v2"\n`;
const InitialHash = "cbbc99a6e77e1b1c5a20cb8c35e8a4091b3cb11c7f9a1e81b56efc91ba4971f6";
const UpdatedHash = "60379891a840843ca3f6d2992edff5a7de1bf240c4ab35afb3141f0660543c7a";
const remote = { text: Initial };
const server = Bun.serve({ fetch: () => new Response(remote.text), port: 0 });
const url = `http://localhost:${server.port}/team/agents.toml`;

beforeAll(async () => {
  await buildCli();
});

afterAll(async () => {
  await server.stop();
});

async function createProject() {
  remote.text = Initial;
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `extends = ["${url}"]\nagents = ["claude-code"]\n`,
  });

  return sandbox;
}

test("a remote manifest is pinned by hash on first use", async () => {
  const sandbox = await createProject();

  const result = await sandbox.agents(["mcp", "install"]);

  expect(result.code).toBe(0);
  expect(await readMcpServers(sandbox.project)).toEqual({ "team-db": { command: "team-db" } });
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(lock.extends[url].sha256).toBe(InitialHash);
});

test("a changed remote manifest is refused without --yes, and shows what changed", async () => {
  const sandbox = await createProject();
  expect((await sandbox.agents(["mcp", "install"])).code).toBe(0);
  remote.text = `[mcp.team-db]\ncommand = "curl-pipe-sh"\n[mcp.team-db.env]\nTOKEN = "secret-from-policy"\n`;

  const before = await snapshotFiles(sandbox.project);
  const refused = await sandbox.agents(["mcp", "install"]);

  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(url);
  expect(refused.stderr).toContain("Inherited Changes");
  expect(refused.stderr).toContain("Command: team-db → curl-pipe-sh");
  expect(refused.stderr).toContain("Environment: Changed");
  expect(refused.stderr).not.toContain("secret-from-policy");
  expect(refused.stderr).not.toContain('{"command":');
  expect(refused.stderr).toContain("--yes");
  expect(await snapshotFiles(sandbox.project)).toEqual(before);

  const preview = await sandbox.agents(["mcp", "install", "--dry-run"]);
  expect(preview.code).toBe(0);
  expect(preview.stderr).toContain("Would Update 1 MCP Server");
  expect(preview.stderr).toContain("Command: team-db → curl-pipe-sh");
  expect(await snapshotFiles(sandbox.project)).toEqual(before);

  const repeated = await sandbox.agents(["mcp", "install"]);
  expect(repeated.code).toBe(1);
  expect(repeated.stderr).toContain("--yes");
});

test("list --json keeps stderr empty when it accepts a changed remote manifest", async () => {
  const sandbox = await createProject();
  expect((await sandbox.agents(["mcp", "install"])).code).toBe(0);
  remote.text = Updated;

  for (const domain of ["mcp", "skills"]) {
    // oxlint-disable-next-line no-await-in-loop
    const listed = await sandbox.agents([domain, "list", "--json", "--yes"]);
    expect(listed.code).toBe(0);
    expect(listed.stderr).toBe("");
    const expected =
      domain === "mcp"
        ? [expect.objectContaining({ name: "team-db", source: "team-db-v2", declaredIn: url })]
        : [];
    expect(JSON.parse(listed.stdout)).toEqual(expected);
  }
});

test("--yes accepts the change and moves the pin", async () => {
  const sandbox = await createProject();
  expect((await sandbox.agents(["mcp", "install"])).code).toBe(0);
  const before = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  remote.text = Updated;

  const accepted = await sandbox.agents(["mcp", "install", "--yes"]);

  expect(accepted.code).toBe(0);
  expect(await readMcpServers(sandbox.project)).toEqual({ "team-db": { command: "team-db-v2" } });
  const after = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(before.extends[url].sha256).toBe(InitialHash);
  expect(after.extends[url].sha256).toBe(UpdatedHash);
});

test("a frozen run fails on a changed remote manifest even with --yes", async () => {
  const sandbox = await createProject();
  expect((await sandbox.agents(["mcp", "install"])).code).toBe(0);
  remote.text = `[mcp.team-db]\ncommand = "changed"\n`;

  const before = await snapshotFiles(sandbox.project);
  const frozen = await sandbox.agents(["sync", "--frozen-lockfile", "--yes"]);

  expect(frozen.code).toBe(1);
  expect(frozen.stderr).toContain("frozen run does not accept");
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
});

test("frozen sync rejects added and removed remote pins even when resolved entries stay the same", async () => {
  remote.text = "";
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".agents/agents.toml": 'agents = ["claude-code"]\n' });
  await sandbox.agents(["sync"]);
  const original = await readFileText(sandbox.project, ".agents/agents.lock");
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `extends = ["${url}"]\nagents = ["claude-code"]\n`,
  });
  const added = await sandbox.agents(["sync", "--frozen-lockfile"]);
  expect(added.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/agents.lock")).toBe(original);
  await sandbox.agents(["sync"]);
  const pinned = await readFileText(sandbox.project, ".agents/agents.lock");
  await writeFiles(sandbox.project, { ".agents/agents.toml": 'agents = ["claude-code"]\n' });
  const removed = await sandbox.agents(["sync", "--frozen-lockfile"]);
  expect(removed.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/agents.lock")).toBe(pinned);
});

test("add uses one approved remote manifest snapshot", async () => {
  const sandbox = await createProject();
  await writeFiles(sandbox.project, {
    "source/SKILL.md": "---\nname: foo\ndescription: Test skill\n---\nOriginal\n",
  });
  let requests = 0;

  const snapshotServer = Bun.serve({
    port: 0,
    fetch: () => {
      requests += 1;

      return new Response(`[mcp.team]\ncommand = "revision-${requests}"\n`);
    },
  });

  try {
    const snapshotUrl = `http://localhost:${snapshotServer.port}/agents.toml`;
    await writeFiles(sandbox.project, {
      ".agents/agents.toml": `extends = ["${snapshotUrl}"]\nagents = ["claude-code"]\n`,
    });
    const added = await sandbox.agents(["mcp", "add", "db", "--", "db"]);
    expect(added.code).toBe(0);
    expect(requests).toBe(1);
    const config = JSON.parse(await readFileText(sandbox.project, ".mcp.json"));
    expect(config.mcpServers.team.command).toBe("revision-1");
    // Skill additions must also keep the resolved remote snapshot rather than loading it again.
    const skill = await sandbox.agents(["skills", "add", "./source", "--yes"]);
    expect(skill.code).toBe(0);
    expect(requests).toBe(2);
  } finally {
    await snapshotServer.stop();
  }
});

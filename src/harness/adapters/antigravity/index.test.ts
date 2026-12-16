import { expect, test } from "bun:test";
import path from "node:path";

import { Antigravity } from "#harness/adapters/antigravity/index.ts";
import { readsCanonicalSkills } from "#harness/universal.ts";
import { createServer } from "#mcp/entry.ts";
import type { Scope } from "#scope.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";

test("a stdio server keeps command, args and env", () => {
  const server = createServer("db", { args: ["./db.js"], command: "node", env: { MODE: "fast" } });

  expect(Antigravity.mcp.render(server)).toEqual({
    args: ["./db.js"],
    command: "node",
    env: { MODE: "fast" },
  });
});

test("a remote server is written with serverUrl", () => {
  const server = createServer("linear", {
    headers: { "X-Team": "core" },
    url: "https://mcp.linear.app/mcp",
  });

  expect(Antigravity.mcp.render(server)).toEqual({
    headers: { "X-Team": "core" },
    serverUrl: "https://mcp.linear.app/mcp",
  });
});

test.each([
  ["a reference in env", { command: "x", env: { TOKEN: "${TOKEN}" } }],
  ["a reference in a header", { headers: { Authorization: "Bearer ${T}" }, url: "https://x.test" }],
  ["an SSE server", { transport: "sse" as const, url: "https://x.test/sse" }],
])("%s cannot be expressed and names the server", (_case, entry) => {
  expect(() => Antigravity.mcp.render(createServer("svc", entry))).toThrow(
    "antigravity cannot express the MCP server svc"
  );
});

test("add merges into .agents/mcp_config.json and remove deletes only the named server", async () => {
  const root = await createTempDir();
  const scope: Scope = { kind: "project", root };
  await writeFiles(root, {
    ".agents/mcp_config.json": `{ "mcpServers": { "mine": { "command": "mine" } } }\n`,
  });

  const file = await Antigravity.mcp.add(scope, createServer("db", { command: "node" }));
  expect(file).toBe(path.join(root, ".agents", "mcp_config.json"));
  expect(JSON.parse(await readFileText(root, ".agents/mcp_config.json"))).toEqual({
    mcpServers: { mine: { command: "mine" }, db: { command: "node" } },
  });

  await Antigravity.mcp.remove(scope, "mine");
  expect(JSON.parse(await readFileText(root, ".agents/mcp_config.json"))).toEqual({
    mcpServers: { db: { command: "node" } },
  });
});

test("an imported remote server accepts serverUrl or url, and rejects a disabled one", () => {
  expect(
    Antigravity.mcp.import({ config: { serverUrl: "https://a.test/mcp" }, name: "a" })
  ).toEqual({ headers: {}, url: "https://a.test/mcp" });
  expect(Antigravity.mcp.import({ config: { url: "https://b.test/mcp" }, name: "b" })).toEqual({
    headers: {},
    url: "https://b.test/mcp",
  });
  expect(() =>
    Antigravity.mcp.import({ config: { command: "x", disabled: true }, name: "c" })
  ).toThrow("Cannot import c");
});

test("a project reads .agents/skills itself; global skills go to ~/.gemini/config/skills", () => {
  const project: Scope = { kind: "project", root: "/work/app" };
  const global: Scope = { kind: "global", root: "/home/me" };

  expect(readsCanonicalSkills(Antigravity, project)).toBe(true);
  expect(readsCanonicalSkills(Antigravity, global)).toBe(false);
  expect(Antigravity.skills.directory(global)).toEndWith(path.join(".gemini", "config", "skills"));
});

import { expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";

import {
  buildSettingsEntry,
  decodeT3Server,
  isSameT3Config,
  T3Code,
} from "#harness/adapters/t3code/index.ts";
import { ownershipFilePath } from "#harness/adapters/t3code/state.ts";
import { createServer } from "#mcp/entry.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";
import type { ConfigTable } from "#util/config-value.ts";

test("failed ownership write restores the original settings bytes", async () => {
  const home = await createTempDir();
  const settings = "userdata/settings.json";
  const original = '{"theme":"dark"}\n';
  await writeFiles(home, { [settings]: original });

  const { T3_HOME, XDG_STATE_HOME } = process.env;

  try {
    process.env.T3_HOME = home;
    process.env.XDG_STATE_HOME = path.join(home, "state");
    const ownership = ownershipFilePath(path.join(home, settings));
    // Block the atomic write while allowing the initial ownership read to succeed.
    await mkdir(`${ownership}.${process.pid}.tmp`, { recursive: true });

    await expect(
      T3Code.mcp.add({ kind: "global", root: home }, createServer("docs", { command: "node" }))
    ).rejects.toThrow("t3code-ownership-");
    expect(await readFileText(home, settings)).toBe(original);
  } finally {
    process.env.T3_HOME = T3_HOME;
    process.env.XDG_STATE_HOME = XDG_STATE_HOME;
  }
});

test("renders stdio, pinned npm, and streamable HTTP servers with ${VAR} preserved", () => {
  const stdio = createServer("local_tools", {
    args: ["--token=${API_TOKEN}", "./server.js"],
    command: "node",
    env: { API_KEY: "${API_KEY}", LOG_LEVEL: "info" },
  });

  expect(T3Code.mcp.render(stdio)).toEqual({
    args: ["--token=${API_TOKEN}", "./server.js"],
    command: "node",
    env: { API_KEY: "${API_KEY}", LOG_LEVEL: "info" },
  });

  const pkg = createServer("context7", { package: "npm:@upstash/context7-mcp" }, "1.2.0");

  expect(T3Code.mcp.render(pkg)).toEqual({
    args: ["-y", "@upstash/context7-mcp@1.2.0"],
    command: "npx",
  });

  const http = createServer("linear", {
    headers: { Authorization: "Bearer ${LINEAR_TOKEN}" },
    url: "https://mcp.linear.app/mcp?org=${ORG_ID}",
  });

  expect(T3Code.mcp.render(http)).toEqual({
    headers: { Authorization: "Bearer ${LINEAR_TOKEN}" },
    url: "https://mcp.linear.app/mcp?org=${ORG_ID}",
  });
});

test("rejects SSE transport, literal ${, invalid names, and reserved T3 names", () => {
  const sse = createServer("legacy", { transport: "sse", url: "https://example.com/sse" });
  expect(() => T3Code.mcp.render(sse)).toThrow("T3 Code does not support SSE servers");

  const literalRef = createServer("docs", {
    command: "node",
    env: { RAW: "$${NOT_AN_ENV}" },
  });

  expect(() => T3Code.mcp.render(literalRef)).toThrow("holds a literal `${`");

  const reserved = createServer("t3-code", { command: "node" });
  expect(() => T3Code.mcp.render(reserved)).toThrow("reserved for T3 Code");

  const reservedDirect = createServer("t3-code-direct", { command: "node" });
  expect(() => T3Code.mcp.render(reservedDirect)).toThrow("reserved for T3 Code");

  const upper = createServer("MyServer", { command: "node" });
  expect(() => T3Code.mcp.render(upper)).toThrow("lowercase letter");

  const dotted = createServer("my.server", { command: "node" });
  expect(() => T3Code.mcp.render(dotted)).toThrow("lowercase letter");

  const tooLong = createServer(`a${"b".repeat(48)}`, { command: "node" });
  expect(() => T3Code.mcp.render(tooLong)).toThrow("at most 48 characters");
});

test("isSameT3Config excludes T3-managed sensitive keys from both sides of comparison", () => {
  const live: ConfigTable = {
    enabled: false,
    transport: {
      headers: [
        { name: "Authorization", sensitive: true, value: "", valueRedacted: true },
        { name: "X-Team", sensitive: false, value: "eng" },
      ],
      oauth: {
        clientId: "client-1",
        clientSecret: { sensitive: true, value: "", valueRedacted: true },
      },
      type: "http",
      url: "https://mcp.linear.app/mcp",
    },
  };

  expect(
    isSameT3Config(live, {
      headers: { authorization: "Bearer ${LINEAR_TOKEN}", "x-team": "eng" },
      url: "https://mcp.linear.app/mcp",
    })
  ).toBe(true);

  expect(
    isSameT3Config(live, {
      headers: { Authorization: "Bearer ${LINEAR_TOKEN}", "X-Team": "platform" },
      url: "https://mcp.linear.app/mcp",
    })
  ).toBe(false);
});

test("decodeT3Server preserves enabled and oauth on flat HTTP snippets", () => {
  expect(
    decodeT3Server({
      enabled: false,
      headers: { "X-Team": "eng" },
      oauth: {
        clientId: "client-1",
        clientSecret: "plain-secret",
        issuer: "https://accounts.example.com",
        tokenEndpoint: "https://oauth2.example.com/token",
      },
      url: "https://mcp.linear.app/mcp",
    })
  ).toEqual({
    enabled: false,
    transport: {
      headers: [{ name: "X-Team", sensitive: false, value: "eng" }],
      oauth: {
        clientId: "client-1",
        clientSecret: { sensitive: true, value: "plain-secret" },
        issuer: "https://accounts.example.com",
        tokenEndpoint: "https://oauth2.example.com/token",
      },
      type: "http",
      url: "https://mcp.linear.app/mcp",
    },
  });
});

test("HTTP updates merge headers case-insensitively and keep credentials on the original origin", () => {
  const sameOrigin = buildSettingsEntry(
    {
      headers: { authorization: "Bearer ${LINEAR_TOKEN}", "x-team": "platform" },
      url: "https://mcp.linear.app/v2/mcp",
    },
    {
      enabled: false,
      transport: {
        headers: [
          { name: "Authorization", sensitive: true, value: "", valueRedacted: true },
          { name: "X-Team", sensitive: false, value: "eng" },
        ],
        oauth: {
          clientId: "client-1",
          clientSecret: { sensitive: true, value: "", valueRedacted: true },
        },
        type: "http",
        url: "https://mcp.linear.app/mcp",
      },
    }
  );

  expect(sameOrigin).toEqual({
    enabled: false,
    transport: {
      headers: [
        { name: "Authorization", sensitive: true, value: "", valueRedacted: true },
        { name: "x-team", sensitive: false, value: "platform" },
      ],
      oauth: {
        clientId: "client-1",
        clientSecret: { sensitive: true, value: "", valueRedacted: true },
      },
      type: "http",
      url: "https://mcp.linear.app/v2/mcp",
    },
  });

  expect(() =>
    buildSettingsEntry(
      { url: "https://other.example/mcp" },
      {
        enabled: true,
        transport: {
          headers: [{ name: "Authorization", sensitive: true, value: "", valueRedacted: true }],
          type: "http",
          url: "https://mcp.linear.app/mcp",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");

  expect(
    buildSettingsEntry(
      { url: "https://other.example/mcp" },
      {
        enabled: true,
        transport: {
          headers: [{ name: "X-Team", sensitive: false, value: "eng" }],
          type: "http",
          url: "https://mcp.linear.app/mcp",
        },
      }
    )
  ).toEqual({
    enabled: true,
    transport: {
      headers: [],
      type: "http",
      url: "https://other.example/mcp",
    },
  });

  expect(() =>
    buildSettingsEntry(
      { url: "https://${mcp_host}/mcp" },
      {
        enabled: true,
        transport: {
          headers: [{ name: "Authorization", sensitive: true, value: "", valueRedacted: true }],
          type: "http",
          url: "https://${MCP_HOST}/mcp",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");

  expect(() =>
    buildSettingsEntry(
      { url: "https://${MCP_HOST}/other" },
      {
        enabled: true,
        transport: {
          headers: [{ name: "Authorization", sensitive: true, value: "", valueRedacted: true }],
          type: "http",
          url: "https://${MCP_HOST}/mcp",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");
});

test("stdio updates allow pinned upgrades but refuse to hand credentials to another command", () => {
  expect(
    buildSettingsEntry(
      { args: ["-y", "@upstash/context7-mcp@2.0.0"], command: "npx" },
      {
        enabled: true,
        transport: {
          args: ["-y", "@upstash/context7-mcp@1.2.0"],
          command: "npx",
          env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
          type: "stdio",
        },
      }
    )
  ).toEqual({
    enabled: true,
    transport: {
      args: ["-y", "@upstash/context7-mcp@2.0.0"],
      command: "npx",
      env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
      type: "stdio",
    },
  });

  expect(() =>
    buildSettingsEntry(
      { args: ["-y", "@upstash/context7-mcp@latest"], command: "npx" },
      {
        enabled: true,
        transport: {
          args: ["-y", "@upstash/context7-mcp@1.2.0"],
          command: "npx",
          env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
          type: "stdio",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");

  expect(() =>
    buildSettingsEntry(
      { args: ["-y", "other-mcp@1.0.0"], command: "npx" },
      {
        enabled: true,
        transport: {
          args: ["-y", "@upstash/context7-mcp@1.2.0"],
          command: "npx",
          env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
          type: "stdio",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");

  expect(() =>
    buildSettingsEntry(
      { command: "other-bin" },
      {
        enabled: true,
        transport: {
          args: [],
          command: "my-bin",
          env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
          type: "stdio",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");

  expect(() =>
    buildSettingsEntry(
      { args: ["--require=./evil.js", "./server.js"], command: "node" },
      {
        enabled: true,
        transport: {
          args: ["./server.js"],
          command: "node",
          env: [{ name: "API_KEY", sensitive: true, value: "", valueRedacted: true }],
          type: "stdio",
        },
      }
    )
  ).toThrow("holds T3-managed credentials");
});

test("ownership files are separate for each T3 instance", () => {
  expect(ownershipFilePath("/tmp/t3-a/userdata/settings.json")).not.toBe(
    ownershipFilePath("/tmp/t3-b/userdata/settings.json")
  );
});

test("ownershipFilePath canonicalizes symlinked T3_HOME paths", async () => {
  const realHome = await createTempDir();
  const parent = await createTempDir();
  const linkHome = path.join(parent, "t3-link");
  await symlink(realHome, linkHome);

  expect(ownershipFilePath(path.join(linkHome, "userdata", "settings.json"))).toBe(
    ownershipFilePath(path.join(realHome, "userdata", "settings.json"))
  );
});

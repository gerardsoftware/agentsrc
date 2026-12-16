import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { createAntigravityUsage } from "#harness/adapters/antigravity/usage.ts";
import { literal, parseImported } from "#harness/import-value.ts";
import type { HarnessServer, SkillAdapter, SkillOperations } from "#harness/registry.ts";
import { createLinkedSkills } from "#harness/skill-dirs.ts";
import { UniversalSkills } from "#harness/universal.ts";
import { assertIgnoredFile } from "#local/git.ts";
import type { McpServer } from "#mcp/entry.ts";
import { getLiteral, hasReference } from "#mcp/env.ts";
import type { EnvValue } from "#mcp/env.ts";
import type { Scope } from "#scope.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { getValue, isTable } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import { parseJson, removeJsonValue, setJsonValue } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const ServersKey = "mcpServers";
const ConfigName = "mcp_config.json";

/** The state directories of the Antigravity app and IDE, and of the CLI. They share one config. */
const StateDirs = ["antigravity", "antigravity-cli"];

/** Global skills are shared by every Antigravity surface. The CLI does not read `~/.agents/skills`. */
const GlobalSkills = createLinkedSkills(() => path.join(sharedConfigDir(), "skills"));

/** A project reads `.agents/skills` itself. Global skills need a link or copy. */
const Skills: SkillOperations = {
  directory: (scope) => pick(scope).directory(scope),
  add: (scope, skill) => pick(scope).add(scope, skill),
  find: (scope, name) => pick(scope).find(scope, name),
  list: (scope) => pick(scope).list(scope),
  remove: (scope, name, source, previousSources) =>
    pick(scope).remove(scope, name, source, previousSources),
};

export const Antigravity: SkillAdapter = {
  detect: (scope) =>
    scope?.kind === "project"
      ? existsSync(configFile(scope))
      : StateDirs.some((name) => existsSync(path.join(geminiDir(), name))),

  id: "antigravity",

  mcp: {
    location: configFile,
    import: importServer,
    async add(scope, server) {
      const file = configFile(scope);
      const text = (await readText(file)) ?? "";
      await writeFileAtomic(file, setJsonValue(text, [ServersKey, server.name], render(server)));

      return file;
    },

    async find(scope, name) {
      const servers = await listServers(scope);

      return servers.find((server) => server.name === name);
    },

    list: (scope) => listServers(scope),

    // The project config may hold shared servers too, so a local server needs it ignored already.
    async prepare(scope) {
      if (scope.kind === "project" && scope.local) {
        await assertIgnoredFile(scope, configFile(scope), "Antigravity");
      }
    },

    async remove(scope, name) {
      const file = configFile(scope);
      const text = await readText(file);

      if (text !== undefined) {
        await writeFileAtomic(file, removeJsonValue(text, [ServersKey, name]));
      }
    },

    render,
    manualAuthHint:
      "Run `agy` and use `/mcp` → Authenticate, or authenticate in the Antigravity app.",
  },

  usage: createAntigravityUsage(),

  skills: Skills,
};

function pick(scope: Scope) {
  return scope.kind === "global" ? GlobalSkills : UniversalSkills;
}

function geminiDir() {
  return path.join(homedir(), ".gemini");
}

/** The config that the Antigravity app, IDE and CLI share. */
function sharedConfigDir() {
  return path.join(geminiDir(), "config");
}

function configFile(scope: Scope) {
  return scope.kind === "global"
    ? path.join(sharedConfigDir(), ConfigName)
    : path.join(scope.root, ".agents", ConfigName);
}

async function listServers(scope: Scope): Promise<Array<HarnessServer>> {
  const file = configFile(scope);
  const text = await readText(file);

  if (text === undefined || text.trim() === "") {
    return [];
  }

  const servers = getValue(parseJson(text, file), [ServersKey]);

  return isTable(servers)
    ? Object.entries(servers).map(([name, value]) => ({ config: value, name }))
    : [];
}

/** Antigravity does not expand environment references, so every value must be literal. */
function render(server: McpServer): ConfigTable {
  const text = (value: EnvValue, field: string) => {
    if (hasReference(value)) {
      throw inexpressible(server.name, `Antigravity has no environment references in ${field}`);
    }

    return getLiteral(value);
  };

  const table = (values: Record<string, EnvValue>, field: string) =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, text(value, `\`${field}.${key}\``)])
    );

  if (server.kind === "remote") {
    if (server.transport === "sse") {
      throw inexpressible(server.name, "Antigravity does not support SSE servers");
    }

    return {
      serverUrl: text(server.url, "`url`"),
      ...withEntries("headers", table(server.headers, "headers")),
    };
  }

  return {
    command: server.command,
    ...withEntries(
      "args",
      server.args.map((arg) => text(arg, "`args`"))
    ),
    ...withEntries("env", table(server.env, "env")),
  };
}

function inexpressible(name: string, reason: string) {
  return new OperationError(`antigravity cannot express the MCP server ${name}: ${reason}.`);
}

/** Leaves an empty list or table out of the rendered entry. */
function withEntries(key: string, value: Array<string> | Record<string, string>) {
  return Object.keys(value).length === 0 ? {} : { [key]: value };
}

const Headers = z.record(z.string(), z.string()).optional();

const ImportSchema = z.union([
  z.strictObject({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    disabled: z.literal(false).optional(),
  }),
  z.strictObject({
    serverUrl: z.string().min(1),
    headers: Headers,
    disabled: z.literal(false).optional(),
  }),
  z.strictObject({
    url: z.string().min(1),
    headers: Headers,
    disabled: z.literal(false).optional(),
  }),
]);

function importServer(server: HarnessServer) {
  const config = parseImported(ImportSchema, server);

  if ("command" in config) {
    return {
      command: config.command,
      args: config.args?.map(literal),
      env: importTable(config.env),
    };
  }

  const url = "serverUrl" in config ? config.serverUrl : config.url;

  return { url: literal(url), headers: importTable(config.headers) };
}

function importTable(values: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [key, literal(value)])
  );
}

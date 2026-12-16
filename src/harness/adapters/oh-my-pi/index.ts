import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { createOhMyPiUsage } from "#harness/adapters/oh-my-pi/usage.ts";
import { literal, parseImported } from "#harness/import-value.ts";
import type { HarnessServer, SkillAdapter } from "#harness/registry.ts";
import { UniversalSkills } from "#harness/universal.ts";
import { assertIgnoredFile } from "#local/git.ts";
import type { McpServer } from "#mcp/entry.ts";
import { formatEnvValue } from "#mcp/env.ts";
import type { EnvValue } from "#mcp/env.ts";
import type { Scope } from "#scope.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { getValue, isTable } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import { parseJson, removeJsonValue, setJsonValue } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const ServersKey = "mcpServers";

/** oh-my-pi reads `.agents/skills` in a project and `~/.agents/skills` globally, so it needs no links. */
export const OhMyPi: SkillAdapter = {
  detect: (scope) =>
    scope?.kind === "project"
      ? existsSync(path.join(scope.root, ".omp"))
      : existsSync(configRoot()),

  id: "oh-my-pi",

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
        await assertIgnoredFile(scope, configFile(scope), "oh-my-pi");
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
  },

  usage: createOhMyPiUsage(),

  skills: UniversalSkills,
};

/** `~/.omp`, renamed by `PI_CONFIG_DIR`. */
function configRoot() {
  return path.join(homedir(), process.env.PI_CONFIG_DIR || ".omp");
}

/**
 * The active profile's agent directory. `PI_CODING_AGENT_DIR` moves only the default profile's,
 * as in oh-my-pi itself.
 */
function agentDir() {
  const profile = process.env.OMP_PROFILE || process.env.PI_PROFILE;

  if (profile) {
    return path.join(configRoot(), "profiles", profile, "agent");
  }

  const override = process.env.PI_CODING_AGENT_DIR;

  return override ? path.resolve(override) : path.join(configRoot(), "agent");
}

function configFile(scope: Scope) {
  return scope.kind === "global"
    ? path.join(agentDir(), "mcp.json")
    : path.join(scope.root, ".omp", "mcp.json");
}

async function listServers(scope: Scope): Promise<Array<HarnessServer>> {
  const file = configFile(scope);
  const text = await readText(file);

  if (text === undefined || text.trim() === "") {
    return [];
  }

  const servers = getValue(parseJson(text, file), [ServersKey]);

  return isTable(servers)
    ? Object.entries(servers).map(([name, config]) => ({ config, name }))
    : [];
}

/**
 * oh-my-pi expands `${NAME}` in every field and runs an `env` or `headers` value that starts with
 * `!` as a command. It has no escapes, so such literal text cannot be expressed.
 */
function render(server: McpServer): ConfigTable {
  const text = (value: EnvValue, field: string) => formatValue(value, server.name, field);

  const table = (values: Record<string, EnvValue>, field: string) =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const formatted = text(value, `${field}.${key}`);

        if (formatted.startsWith("!")) {
          throw inexpressible(
            server.name,
            `${field}.${key} starts with \`!\`, which oh-my-pi would run as a command`
          );
        }

        return [key, formatted];
      })
    );

  if (server.kind === "remote") {
    return {
      type: server.transport,
      url: text(server.url, "url"),
      ...withEntries("headers", table(server.headers, "headers")),
    };
  }

  return {
    command: server.command,
    ...withEntries(
      "args",
      server.args.map((arg) => text(arg, "args"))
    ),
    ...withEntries("env", table(server.env, "env")),
  };
}

function formatValue(value: EnvValue, name: string, field: string) {
  return formatEnvValue(value, {
    reference: (variable) => `\${${variable}}`,
    text: (part) => {
      if (part.includes("${")) {
        throw inexpressible(name, `${field} holds a literal \`\${\`, which oh-my-pi would expand`);
      }

      return part;
    },
  });
}

function inexpressible(name: string, reason: string) {
  return new OperationError(`oh-my-pi cannot express the MCP server ${name}: ${reason}.`);
}

/** Leaves an empty list or table out of the rendered entry. */
function withEntries(key: string, value: Array<string> | Record<string, string>) {
  return Object.keys(value).length === 0 ? {} : { [key]: value };
}

const Values = z.record(z.string(), z.string()).optional();

const ImportSchema = z.union([
  z.strictObject({
    type: z.literal("stdio").optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: Values,
    enabled: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.enum(["http", "sse"]).optional(),
    url: z.string().min(1),
    headers: Values,
    enabled: z.literal(true).optional(),
  }),
]);

function importServer(server: HarnessServer) {
  const { type, ...config } = parseImported(ImportSchema, server);

  if ("command" in config) {
    return {
      command: config.command,
      args: config.args?.map(importValue),
      env: importValues(server.name, config.env),
    };
  }

  const entry = {
    url: importValue(config.url),
    headers: importValues(server.name, config.headers),
  };

  return type === "sse" ? { ...entry, transport: "sse" as const } : entry;
}

function importValues(name: string, values: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => {
      if (value.startsWith("!")) {
        throw new OperationError(`Cannot import ${name}: command values cannot be imported.`);
      }

      return [key, importValue(value)];
    })
  );
}

/** Keeps `${NAME}` as a reference. A default, as in `${NAME:-x}`, has no manifest form. */
function importValue(value: string) {
  if (/\$\{[^}]*:-/u.test(value)) {
    throw new OperationError("Default values in references cannot be imported into agents.toml.");
  }

  return literal(value).replaceAll(/\$\$\{(?<name>[A-Za-z_][A-Za-z0-9_]*)\}/gu, "$${$<name>}");
}

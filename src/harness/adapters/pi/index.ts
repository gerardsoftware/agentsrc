import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { literal, parseImported } from "#harness/import-value.ts";
import type { HarnessServer, SkillAdapter } from "#harness/registry.ts";
import { UniversalSkills } from "#harness/universal.ts";
import { displayPath } from "#ledger.ts";
import { assertIgnoredFile } from "#local/git.ts";
import type { McpServer } from "#mcp/entry.ts";
import { formatEnvValue, getLiteral, hasReference } from "#mcp/env.ts";
import type { EnvValue } from "#mcp/env.ts";
import type { Scope } from "#scope.ts";
import { Ui } from "#ui.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { getValue, isTable } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import { parseJson, removeJsonValue, setJsonValue } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const ServersKey = "mcpServers";

/** Pi reads `.agents/skills` in a project and `~/.agents/skills` globally, so it needs no links. */
export const Pi: SkillAdapter = {
  detect: (scope) =>
    scope?.kind === "project" ? existsSync(path.join(scope.root, ".pi")) : existsSync(agentDir()),

  id: "pi",

  mcp: {
    location: configFile,
    import: importServer,
    async add(scope, server) {
      const file = configFile(scope);
      const text = (await readText(file)) ?? "";
      await writeFileAtomic(file, setJsonValue(text, [ServersKey, server.name], render(server)));

      if (scope.kind === "project") {
        Ui.hint(`Pi loads ${Ui.code(displayPath(file))} only after you trust this project.`);
      }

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
        await assertIgnoredFile(scope, configFile(scope), "Pi");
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

  skills: UniversalSkills,
};

function agentDir() {
  const override = process.env.PI_CODING_AGENT_DIR;

  return override ? path.resolve(override) : path.join(homedir(), ".pi", "agent");
}

function configFile(scope: Scope) {
  return scope.kind === "global"
    ? path.join(agentDir(), "mcp.json")
    : path.join(scope.root, ".pi", "mcp.json");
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

/** Pi expands references in `env` and `headers` only. Pi supports streamable HTTP only. */
function render(server: McpServer): ConfigTable {
  const plain = (value: EnvValue, field: string) => {
    if (hasReference(value)) {
      throw inexpressible(server.name, `Pi has no environment references in \`${field}\``);
    }

    return getLiteral(value);
  };

  if (server.kind === "remote") {
    if (server.transport === "sse") {
      throw inexpressible(server.name, "Pi does not support SSE servers");
    }

    return {
      url: plain(server.url, "url"),
      ...withEntries("headers", formatValues(server.headers)),
    };
  }

  return {
    command: server.command,
    ...withEntries(
      "args",
      server.args.map((arg) => plain(arg, "args"))
    ),
    ...withEntries("env", formatValues(server.env)),
  };
}

function formatValues(values: Record<string, EnvValue>) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, formatValue(value)])
  );
}

/**
 * Pi writes a reference as `${NAME}`. In literal text, `$$` is a `$`, and `$!` is a `!`, which
 * keeps a value that starts with `!` from running as a command.
 */
function formatValue(value: EnvValue) {
  const text = formatEnvValue(value, {
    reference: (name) => `\${${name}}`,
    text: (part) => part.replaceAll("$", "$$$$"),
  });

  return text.startsWith("!") ? `$${text}` : text;
}

function inexpressible(name: string, reason: string) {
  return new OperationError(`pi cannot express the MCP server ${name}: ${reason}.`);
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
    type: z.enum(["http", "streamable-http"]).optional(),
    url: z.string().min(1),
    headers: Values,
    enabled: z.literal(true).optional(),
  }),
]);

function importServer(server: HarnessServer) {
  const config = parseImported(ImportSchema, server);

  if ("command" in config) {
    return {
      command: config.command,
      args: config.args?.map(literal),
      env: importValues(server.name, config.env),
    };
  }

  return { url: literal(config.url), headers: importValues(server.name, config.headers) };
}

// `$$` and `$!` are escapes. `${NAME}` and `$NAME` are references.
const PiToken =
  /\$(?:[$!]|\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)\}|(?<bare>[A-Za-z_][A-Za-z0-9_]*))/gu;

/** Reads Pi's references and escapes into the manifest's own syntax. */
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

function importValue(value: string) {
  let result = "";
  let text = "";
  let position = 0;

  for (const match of value.matchAll(PiToken)) {
    text += value.slice(position, match.index);
    position = match.index + match[0].length;
    const variable = match.groups?.braced ?? match.groups?.bare;

    if (variable === undefined) {
      text += match[0].slice(1);
      continue;
    }

    result += `${literal(text)}\${${variable}}`;
    text = "";
  }

  return result + literal(text + value.slice(position));
}

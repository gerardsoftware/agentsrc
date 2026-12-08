import { rm } from "node:fs/promises";

import semver from "semver";
import { z } from "zod";

import { OperationError } from "#errors.ts";
import {
  addOwnedServer,
  hasOwnedServers,
  isOwnedServer,
  listOwnedServers,
  removeOwnedServer,
  settingsFilePath,
} from "#harness/adapters/t3code/state.ts";
import { parseImported } from "#harness/import-value.ts";
import type { Adapter, HarnessServer } from "#harness/registry.ts";
import type { McpServer } from "#mcp/entry.ts";
import { formatEnvValue } from "#mcp/env.ts";
import type { EnvValue } from "#mcp/env.ts";
import type { Scope } from "#scope.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { getValue, isSameValue, isTable } from "#util/config-value.ts";
import type { ConfigTable, ConfigValue } from "#util/config-value.ts";
import { parseJson, removeJsonValue, setJsonValue } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const ServersKey = "mcpServers";
const ServerNamePattern = /^[a-z][a-z0-9_-]*$/u;
const ServerNameMaxLength = 48;
const ReservedNames = new Set(["t3-code", "t3-code-direct"]);
const SettingsFileMode = 0o600;
const NpmPackageName = /^(?:@[^/@:\s]+\/)?[^/@:\s]+$/u;

const T3VariableSchema = z.object({
  name: z.string().min(1),
  sensitive: z.boolean().default(false),
  storedAs: z.object({ server: z.string(), variable: z.string() }).optional(),
  value: z.string().default(""),
  valueRedacted: z.boolean().optional(),
});

const T3OAuthSecretSchema = z.object({
  sensitive: z.boolean().default(false),
  storedAs: z.object({ server: z.string() }).optional(),
  value: z.string().default(""),
  valueRedacted: z.boolean().optional(),
});

const T3OAuthSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: T3OAuthSecretSchema.optional(),
  issuer: z.string().min(1).optional(),
  tokenEndpoint: z.string().min(1).optional(),
});

const T3SnippetOAuthSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z
    .union([z.string().transform((value) => ({ sensitive: true, value })), T3OAuthSecretSchema])
    .optional(),
  issuer: z.string().min(1).optional(),
  tokenEndpoint: z.string().min(1).optional(),
});

const T3StdioTransportSchema = z.object({
  args: z.array(z.string()).default([]),
  command: z.string().min(1),
  env: z.array(T3VariableSchema).default([]),
  type: z.literal("stdio"),
});

const T3HttpTransportSchema = z.object({
  headers: z.array(T3VariableSchema).default([]),
  oauth: T3OAuthSchema.optional(),
  type: z.literal("http"),
  url: z.string().min(1),
});

const T3CanonicalServerSchema = z.object({
  enabled: z.boolean().default(true),
  transport: z.union([T3StdioTransportSchema, T3HttpTransportSchema]),
});

const T3SnippetStdioSchema = z.object({
  args: z.array(z.string()).optional(),
  command: z.string().min(1),
  enabled: z.boolean().optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const T3SnippetHttpSchema = z.object({
  enabled: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: T3SnippetOAuthSchema.optional(),
  serverUrl: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
});

export type T3Variable = z.infer<typeof T3VariableSchema>;

export type T3CanonicalServer = z.infer<typeof T3CanonicalServerSchema>;

type RenderedT3Server =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };

export const T3Code: Adapter = {
  detect: () => false,

  id: "t3code",

  mcp: {
    location: () => settingsFilePath(),

    import: importServer,

    async add(scope, server) {
      assertGlobalScope(scope);
      const rendered = renderServer(server);
      const file = settingsFilePath();
      const previous = await readText(file);
      const text = previous ?? "";

      const previousRaw =
        text.trim() === "" ? undefined : getValue(parseJson(text, file), [ServersKey, server.name]);

      const existing = decodeT3Server(previousRaw);
      const next = buildSettingsEntry(rendered, existing);
      await writeFileAtomic(file, setJsonValue(text, [ServersKey, server.name], next), {
        mode: SettingsFileMode,
      });

      try {
        await addOwnedServer(file, server.name);
      } catch (error) {
        await rollbackSettingsEntry(file, server.name, next, previousRaw, previous === undefined);

        throw error;
      }

      return file;
    },

    async find(scope, name) {
      const servers = await listServers(scope);

      return servers.find((server) => server.name === name);
    },

    async hasManaged(scope) {
      if (scope.kind !== "global") {
        return false;
      }

      return await hasOwnedServers(settingsFilePath());
    },

    async isManaged(scope, name) {
      if (scope.kind !== "global") {
        return false;
      }

      return await isOwnedServer(settingsFilePath(), name);
    },

    isSameConfig: isSameT3Config,

    list: (scope) => listServers(scope),

    async listManaged(scope) {
      if (scope.kind !== "global") {
        return [];
      }

      return await listOwnedServers(settingsFilePath());
    },

    prepare(scope) {
      assertGlobalScope(scope);

      return Promise.resolve();
    },

    async release(scope, name) {
      if (scope.kind !== "global") {
        return;
      }

      await removeOwnedServer(settingsFilePath(), name);
    },

    async remove(scope, name) {
      assertGlobalScope(scope);
      const file = settingsFilePath();
      const text = await readText(file);

      if (text !== undefined) {
        await writeFileAtomic(file, removeJsonValue(text, [ServersKey, name]), {
          mode: SettingsFileMode,
        });
      }

      await removeOwnedServer(file, name);
    },

    render,

    supportsScope: (scope) => scope.kind === "global",
  },

  optIn: true,
};

function assertGlobalScope(scope: Scope) {
  if (scope.kind !== "global") {
    throw new OperationError("T3 Code currently supports global scope (-g) only. Re-run with -g.");
  }
}

async function listServers(scope: Scope): Promise<HarnessServer[]> {
  assertGlobalScope(scope);
  const file = settingsFilePath();
  const text = await readText(file);

  if (text === undefined || text.trim() === "") {
    return [];
  }

  const servers = getValue(parseJson(text, file), [ServersKey]);

  if (!isTable(servers)) {
    return [];
  }

  return Object.entries(servers).map(([name, raw]) => ({
    config: raw,
    name,
  }));
}

async function rollbackSettingsEntry(
  file: string,
  name: string,
  written: ConfigTable,
  previousRaw: ConfigValue | undefined,
  wasCreated: boolean
) {
  const current = await readText(file);

  if (current === undefined || current.trim() === "") {
    return;
  }

  const parsed = parseJson(current, file);

  if (!isSameValue(getValue(parsed, [ServersKey, name]), written)) {
    return;
  }

  if (previousRaw !== undefined) {
    await writeFileAtomic(file, setJsonValue(current, [ServersKey, name], previousRaw), {
      mode: SettingsFileMode,
    });

    return;
  }

  const cleaned = removeJsonValue(current, [ServersKey, name]);

  if (wasCreated && isEmptySettings(cleaned, file)) {
    await rm(file, { force: true });

    return;
  }

  await writeFileAtomic(file, cleaned, { mode: SettingsFileMode });
}

function isEmptySettings(text: string, file: string) {
  const parsed = parseJson(text, file);

  if (!isTable(parsed)) {
    return false;
  }

  const keys = Object.keys(parsed);

  if (keys.length === 0) {
    return true;
  }

  return (
    keys.length === 1 &&
    keys[0] === ServersKey &&
    isTable(parsed[ServersKey]) &&
    Object.keys(parsed[ServersKey]).length === 0
  );
}

/** Decodes either T3's canonical `transport` entry or a flat snippet into canonical form. */
export function decodeT3Server(raw: ConfigValue | undefined): T3CanonicalServer | undefined {
  const canonical = T3CanonicalServerSchema.safeParse(raw);

  if (canonical.success) {
    return canonical.data;
  }

  const stdioSnippet = T3SnippetStdioSchema.safeParse(raw);

  if (stdioSnippet.success) {
    return {
      enabled: stdioSnippet.data.enabled ?? true,
      transport: {
        args: stdioSnippet.data.args ?? [],
        command: stdioSnippet.data.command,
        env: Object.entries(stdioSnippet.data.env ?? {}).map(([name, value]) => ({
          name,
          sensitive: false,
          value,
        })),
        type: "stdio",
      },
    };
  }

  const httpSnippet = T3SnippetHttpSchema.safeParse(raw);

  const url = httpSnippet.success
    ? (httpSnippet.data.url ?? httpSnippet.data.serverUrl)
    : undefined;

  if (httpSnippet.success && url !== undefined) {
    const transport: z.infer<typeof T3HttpTransportSchema> = {
      headers: Object.entries(httpSnippet.data.headers ?? {}).map(([name, value]) => ({
        name,
        sensitive: false,
        value,
      })),
      type: "http",
      url,
    };

    if (httpSnippet.data.oauth !== undefined) {
      transport.oauth = httpSnippet.data.oauth;
    }

    return {
      enabled: httpSnippet.data.enabled ?? true,
      transport,
    };
  }

  return undefined;
}

/**
 * Compares a live T3 `settings.json` entry against a rendered manifest server. T3-managed
 * `sensitive: true` keys are excluded from both sides on the same transport so a secret stored in
 * T3 never shows as drift or gets overwritten.
 */
export function isSameT3Config(existing: ConfigValue, rendered: ConfigTable): boolean {
  const decoded = decodeT3Server(existing);

  if (decoded === undefined) {
    return isSameValue(existing, rendered);
  }

  const { transport } = decoded;

  if (transport.type === "stdio") {
    const sensitiveKeys = new Set(
      transport.env.flatMap((variable) => (variable.sensitive ? [variable.name] : []))
    );

    const liveEnv = Object.fromEntries(
      transport.env.flatMap((variable) =>
        variable.sensitive ? [] : [[variable.name, variable.value]]
      )
    );

    const normalizedLive: ConfigTable = {
      command: transport.command,
      ...withEntries("args", transport.args),
      ...withEntries("env", liveEnv),
    };

    const normalizedRendered = stripKeys(rendered, "env", sensitiveKeys);

    return isSameValue(normalizedLive, normalizedRendered);
  }

  const sensitiveKeys = new Set(
    transport.headers.flatMap((variable) =>
      variable.sensitive ? [variable.name.toLowerCase()] : []
    )
  );

  const liveHeaders = Object.fromEntries(
    transport.headers.flatMap((variable) =>
      variable.sensitive ? [] : [[variable.name.toLowerCase(), variable.value]]
    )
  );

  const normalizedLive: ConfigTable = {
    url: transport.url,
    ...withEntries("headers", liveHeaders),
  };

  const normalizedRendered = normalizeHeaderKeys(
    stripKeys(rendered, "headers", sensitiveKeys, true)
  );

  return isSameValue(normalizedLive, normalizedRendered);
}

function stripKeys(
  table: ConfigTable,
  field: "env" | "headers",
  keysToOmit: Set<string>,
  caseInsensitive = false
): ConfigTable {
  if (keysToOmit.size === 0) {
    return table;
  }

  const nested = table[field];

  if (!isTable(nested)) {
    return table;
  }

  const filtered = Object.fromEntries(
    Object.entries(nested).filter(
      ([key]) => !keysToOmit.has(caseInsensitive ? key.toLowerCase() : key)
    )
  );

  const rest = Object.fromEntries(Object.entries(table).filter(([key]) => key !== field));

  return Object.keys(filtered).length === 0 ? rest : { ...rest, [field]: filtered };
}

function normalizeHeaderKeys(table: ConfigTable): ConfigTable {
  const { headers } = table;

  if (!isTable(headers)) {
    return table;
  }

  const lowered = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );

  return { ...table, headers: lowered };
}

/**
 * Builds the canonical `McpServerConfig` written into T3 Code's `settings.json`, preserving
 * T3-managed `enabled` state, `oauth`, and `sensitive: true` variables on the same transport.
 * T3-managed `sensitive: true` keys take precedence over manifest values on the same transport.
 * Rejects HTTP origin changes when T3 holds stored credentials so they are never sent to a new host.
 */
export function buildSettingsEntry(
  rendered: RenderedT3Server,
  existing: T3CanonicalServer | undefined
): ConfigTable {
  const enabled = existing?.enabled ?? true;

  if ("command" in rendered) {
    return buildStdioSettingsEntry(rendered, existing, enabled);
  }

  return buildHttpSettingsEntry(rendered, existing, enabled);
}

function buildStdioSettingsEntry(
  rendered: Extract<RenderedT3Server, { command: string }>,
  existing: T3CanonicalServer | undefined,
  enabled: boolean
): ConfigTable {
  const existingStdio = existing?.transport.type === "stdio" ? existing.transport : undefined;
  const isSame = existingStdio !== undefined && isSameStdioTarget(existingStdio, rendered);

  if (existingStdio !== undefined && !isSame && existingStdio.env.some((v) => v.sensitive)) {
    throw new OperationError(
      `Refusing to change T3 Code MCP server launch target from \`${existingStdio.command}\` to \`${rendered.command}\` because the existing entry holds T3-managed credentials. Remove the server in T3 Code first.`
    );
  }

  return {
    enabled,
    transport: {
      args: rendered.args ?? [],
      command: rendered.command,
      env: mergeVariables(rendered.env, isSame ? existingStdio.env : [], false),
      type: "stdio",
    },
  };
}

function buildHttpSettingsEntry(
  rendered: Extract<RenderedT3Server, { url: string }>,
  existing: T3CanonicalServer | undefined,
  enabled: boolean
): ConfigTable {
  const existingHttp = existing?.transport.type === "http" ? existing.transport : undefined;
  const isSame = existingHttp !== undefined && isSameOrigin(existingHttp.url, rendered.url);

  if (existingHttp !== undefined && !isSame) {
    const hasCredentials =
      existingHttp.oauth !== undefined || existingHttp.headers.some((header) => header.sensitive);

    if (hasCredentials) {
      throw new OperationError(
        `Refusing to change T3 Code MCP server URL from ${existingHttp.url} to ${rendered.url} because the existing entry holds T3-managed credentials. Remove the server in T3 Code first.`
      );
    }
  }

  const transport: ConfigTable = {
    headers: mergeVariables(rendered.headers, isSame ? existingHttp.headers : [], true),
    type: "http",
    url: rendered.url,
  };

  if (isSame && existingHttp.oauth !== undefined) {
    transport.oauth = existingHttp.oauth;
  }

  return { enabled, transport };
}

function isSameOrigin(left: string, right: string) {
  if (left.includes("${") || right.includes("${")) {
    return left === right;
  }

  return (
    URL.canParse(left) && URL.canParse(right) && new URL(left).origin === new URL(right).origin
  );
}

function isSameStdioTarget(
  existing: z.infer<typeof T3StdioTransportSchema>,
  rendered: { command: string; args?: string[] }
): boolean {
  if (existing.command !== rendered.command) {
    return false;
  }

  const nextArgs = rendered.args ?? [];

  if (isSameValue(existing.args, nextArgs)) {
    return true;
  }

  const existingPkg = extractPinnedNpxPackage(existing.command, existing.args);
  const nextPkg = extractPinnedNpxPackage(rendered.command, nextArgs);

  return (
    existingPkg !== undefined &&
    existingPkg === nextPkg &&
    isSameValue(existing.args.slice(2), nextArgs.slice(2))
  );
}

function extractPinnedNpxPackage(command: string, args: string[]): string | undefined {
  const [first, spec] = args;

  if (command !== "npx" || first !== "-y" || spec === undefined) {
    return;
  }

  const at = spec.lastIndexOf("@");

  if (at <= 0) {
    return;
  }

  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);

  if (!NpmPackageName.test(name) || semver.valid(version) === null) {
    return;
  }

  return name;
}

function mergeVariables(
  declared: Record<string, string> | undefined,
  existing: T3Variable[],
  caseInsensitive: boolean
): ConfigTable[] {
  const sensitiveNames = new Set<string>();

  const preserved: ConfigTable[] = existing.flatMap((variable) => {
    if (!variable.sensitive) {
      return [];
    }

    sensitiveNames.add(caseInsensitive ? variable.name.toLowerCase() : variable.name);

    return [toVariableTable(variable)];
  });

  const plain: ConfigTable[] = Object.entries(declared ?? {}).flatMap(([name, value]) =>
    sensitiveNames.has(caseInsensitive ? name.toLowerCase() : name)
      ? []
      : [{ name, sensitive: false, value }]
  );

  return [...preserved, ...plain];
}

function toVariableTable(variable: T3Variable): ConfigTable {
  const entry: ConfigTable = {
    name: variable.name,
    sensitive: variable.sensitive,
    value: variable.value,
  };

  if (variable.valueRedacted !== undefined) {
    entry.valueRedacted = variable.valueRedacted;
  }

  if (variable.storedAs !== undefined) {
    entry.storedAs = variable.storedAs;
  }

  return entry;
}

function render(server: McpServer): ConfigTable {
  return renderServer(server);
}

function renderServer(server: McpServer): RenderedT3Server {
  if (ReservedNames.has(server.name)) {
    throw inexpressible(server.name, `\`${server.name}\` is reserved for T3 Code`);
  }

  if (server.name.length > ServerNameMaxLength || !ServerNamePattern.test(server.name)) {
    throw inexpressible(
      server.name,
      "T3 Code server names must start with a lowercase letter, use lowercase letters, digits, hyphens, or underscores, and be at most 48 characters"
    );
  }

  const text = (value: EnvValue, field: string) => formatValue(value, server.name, field);

  const table = (values: Record<string, EnvValue>, field: string) =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, text(value, `${field}.${key}`)])
    );

  if (server.kind === "remote") {
    if (server.transport === "sse") {
      throw inexpressible(server.name, "T3 Code does not support SSE servers");
    }

    return {
      url: text(server.url, "url"),
      ...withEntries("headers", table(server.headers, "headers")),
    };
  }

  if (server.command.includes("${")) {
    throw inexpressible(server.name, "command holds a literal `${`, which T3 Code would expand");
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

/** T3 Code expands `${VAR}` itself, so a reference is written as it is in the manifest. */
function formatValue(value: EnvValue, name: string, field: string) {
  return formatEnvValue(value, {
    reference: (variable) => `\${${variable}}`,
    text: (literal) => {
      if (literal.includes("${")) {
        throw inexpressible(name, `${field} holds a literal \`\${\`, which T3 Code would expand`);
      }

      return literal;
    },
  });
}

function inexpressible(name: string, reason: string) {
  return new OperationError(`t3code cannot express the MCP server ${name}: ${reason}.`);
}

function withEntries(key: string, value: string[] | Record<string, string>) {
  return Object.keys(value).length === 0 ? {} : { [key]: value };
}

const ImportSchema = z.union([
  z.strictObject({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
  }),
]);

function importServer(server: HarnessServer) {
  return parseImported(ImportSchema, server);
}

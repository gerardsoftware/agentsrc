import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

import { z } from "zod";

import { OperationError } from "#errors.ts";
import { createClaudeUsage } from "#harness/adapters/claude-code/usage.ts";
import { parseImported } from "#harness/import-value.ts";
import { runInteractiveLogin, runStatusCommand, unknownStatuses } from "#harness/mcp-auth.ts";
import type { McpAuth, McpAuthStatus } from "#harness/mcp-auth.ts";
import type { HarnessServer, SkillAdapter } from "#harness/registry.ts";
import { createLinkedSkills } from "#harness/skill-dirs.ts";
import {
  assertUnpublished,
  claimName,
  findMainWorktree,
  findOtherOwner,
  PruneHint,
  releaseName,
  withLocalLock,
} from "#local/git.ts";
import type { McpServer } from "#mcp/entry.ts";
import { formatEnvValue } from "#mcp/env.ts";
import type { EnvValue } from "#mcp/env.ts";
import type { Scope } from "#scope.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { getValue, isTable } from "#util/config-value.ts";
import type { ConfigTable } from "#util/config-value.ts";
import { parseJson, removeJsonValue, setJsonValue } from "#util/json-edit.ts";
import { readText } from "#util/read-text.ts";

const run = promisify(execFile);
const ServersKey = "mcpServers";

/** The registry namespace of local servers, which every project in a repository shares. */
const ClaimNamespace = "claude-code:mcp";

const MissingCli =
  "The `claude` command is not on PATH. agentsrc needs it to change Claude Code's global and local MCP servers.";

export const ClaudeCode: SkillAdapter = {
  detect: (scope) =>
    scope?.kind === "project"
      ? existsSync(projectFile(scope)) || existsSync(path.join(scope.root, ".claude"))
      : existsSync(configDir()) || existsSync(userFile()),

  id: "claude-code",

  mcp: {
    location: (scope) => {
      if (scope.kind === "project" && scope.local) {
        return `${userFile()} (local scope of ${scope.local.repository})`;
      }

      return scope.kind === "global" ? userFile() : projectFile(scope);
    },
    import: importServer,
    async add(scope, server) {
      const config = render(server);
      const cliScope = getCliScope(scope);

      if (cliScope !== undefined) {
        const write = async () => {
          // Every worktree of a repository shares the local servers, so one claims a name first.
          if (scope.kind === "project" && scope.local) {
            await claimName(scope, ClaimNamespace, server.name);
          }

          try {
            // `~/.claude.json` also holds the application's live state, so only the CLI writes it.
            await removeStoredServer(scope, server.name);
            await claude(
              ["mcp", "add-json", "--scope", cliScope, "--", server.name, JSON.stringify(config)],
              scope.root
            );
          } catch (error) {
            await releaseUnstored(scope, server.name);

            throw error;
          }

          if (!(await isStored(scope, server.name))) {
            await releaseUnstored(scope, server.name);

            throw new OperationError(`Claude Code did not store MCP server ${server.name}.`);
          }
        };

        // Another project waits until the claim and the server it guards are both in place.
        await (scope.kind === "project" && scope.local ? withLocalLock(scope, write) : write());

        return `Claude Code ${cliScope} config`;
      }

      const file = projectFile(scope);
      const text = (await readText(file)) ?? "";
      await writeFileAtomic(file, setJsonValue(text, [ServersKey, server.name], config));

      return file;
    },

    async find(scope, name) {
      const servers = await listServers(scope);

      return servers.find((server) => server.name === name);
    },

    list: (scope) => listServers(scope),

    /**
     * A local server lives in Claude Code's config, which must stay out of Git, and its name must
     * not belong to the local manifest of another worktree of the repository.
     */
    async prepare(scope, names) {
      // Only the CLI writes `~/.claude.json`, so it must be there before any harness changes.
      if (getCliScope(scope) !== undefined) {
        await assertCliAvailable();
      }

      if (scope.kind !== "project" || !scope.local) {
        return;
      }

      await assertUnpublished(userFile(), "Claude Code's config file");
      await assertUnpublished(path.join(configDir(), "backups"), "Claude Code's backup directory");

      for (const name of names) {
        // oxlint-disable-next-line no-await-in-loop
        const owner = await findOtherOwner(scope, ClaimNamespace, name);

        if (owner !== undefined) {
          throw new OperationError(
            `Claude Code shares local MCP servers between every project and worktree of a repository, and ${name} belongs to the local manifest of the project ${owner}. Use another name.${PruneHint}`
          );
        }
      }
    },

    async remove(scope, name) {
      if (getCliScope(scope) === undefined) {
        const file = projectFile(scope);
        const text = await readText(file);

        if (text !== undefined) {
          await writeFileAtomic(file, removeJsonValue(text, [ServersKey, name]));
        }

        return;
      }

      if (scope.kind !== "project" || !scope.local) {
        await removeStoredServer(scope, name);

        return;
      }

      await withLocalLock(scope, async () => {
        // A server that another project's local manifest owns stays where it is.
        if ((await findOtherOwner(scope, ClaimNamespace, name)) !== undefined) {
          return;
        }

        await removeStoredServer(scope, name);
        await releaseName(scope, ClaimNamespace, name);
      });
    },

    render,
    auth: createClaudeAuth(),
  },

  usage: createClaudeUsage(configDir, userFile),

  skills: createLinkedSkills((scope) =>
    scope.kind === "global"
      ? path.join(configDir(), "skills")
      : path.join(scope.root, ".claude", "skills")
  ),
};

/**
 * `CLAUDE_CONFIG_DIR` as an absolute path, or nothing when it is unset. A relative value is
 * resolved against the directory that agentsrc runs in. The CLI receives that absolute path, so
 * it writes where agentsrc reads and checks, although it runs from the project root.
 */
function getConfigEnv() {
  const value = process.env.CLAUDE_CONFIG_DIR;

  return value === undefined || value === "" ? undefined : path.resolve(value);
}

function configDir() {
  return getConfigEnv() ?? path.join(homedir(), ".claude");
}

function projectFile(scope: Scope) {
  return path.join(scope.root, ".mcp.json");
}

/**
 * The Claude Code scope that the CLI writes. Claude Code keeps user servers, and local servers
 * under the repository's main worktree, in `~/.claude.json`. A shared project uses `.mcp.json`.
 */
function getCliScope(scope: Scope) {
  if (scope.kind === "project" && scope.local) {
    return "local";
  }

  return scope.kind === "global" ? "user" : undefined;
}

/** The file that holds user-scope and local-scope servers. agentsrc reads it and never writes it. */
function userFile() {
  return path.join(getConfigEnv() ?? homedir(), ".claude.json");
}

async function listServers(scope: Scope): Promise<Array<HarnessServer>> {
  const isStoredByCli = getCliScope(scope) !== undefined;
  const file = isStoredByCli ? userFile() : projectFile(scope);
  const text = await readText(file);

  if (text === undefined || text.trim() === "") {
    return [];
  }

  // Claude Code keys the local servers of every worktree by the repository's main worktree.
  const keys =
    scope.kind === "project" && scope.local
      ? ["projects", await findMainWorktree(scope.local.repository), ServersKey]
      : [ServersKey];

  const servers = getValue(parseJson(text, file), keys);

  if (!isTable(servers)) {
    return [];
  }

  return Object.entries(servers).map(([name, config]) => ({
    config: isStoredByCli ? withoutEmptyArgs(config) : config,
    name,
  }));
}

/** The CLI stores `args: []` for a server without arguments; the rendered entry leaves it out. */
function withoutEmptyArgs(config: HarnessServer["config"]) {
  if (!isTable(config) || !Array.isArray(config.args) || config.args.length > 0) {
    return config;
  }

  return Object.fromEntries(Object.entries(config).filter(([key]) => key !== "args"));
}

async function isStored(scope: Scope, name: string) {
  const servers = await listServers(scope);

  return servers.some((server) => server.name === name);
}

/** Gives up the claim on a local server that a failed add did not store. */
async function releaseUnstored(scope: Scope, name: string) {
  if (scope.kind === "project" && scope.local && !(await isStored(scope, name))) {
    await releaseName(scope, ClaimNamespace, name);
  }
}

async function removeStoredServer(scope: Scope, name: string) {
  const cliScope = getCliScope(scope);

  if (cliScope !== undefined && (await isStored(scope, name))) {
    await claude(["mcp", "remove", "--scope", cliScope, "--", name], scope.root);
  }
}

/** Fails when no `claude` executable is on PATH. Runs nothing. */
async function assertCliAvailable() {
  const names = process.platform === "win32" ? ["claude.exe"] : ["claude"];
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir !== "");
  const candidates = dirs.flatMap((dir) => names.map((name) => path.resolve(dir, name)));
  const found = await Promise.all(candidates.map((file) => isExecutable(file)));

  if (!found.includes(true)) {
    throw new OperationError(MissingCli);
  }
}

async function isExecutable(file: string) {
  try {
    const stats = await stat(file);
    await access(file, process.platform === "win32" ? constants.F_OK : constants.X_OK);

    return stats.isFile();
  } catch {
    return false;
  }
}

function getClaudeEnv() {
  const { CLAUDE_CONFIG_DIR: _relative, ...inherited } = process.env;
  const config = getConfigEnv();

  return config === undefined ? inherited : { ...inherited, CLAUDE_CONFIG_DIR: config };
}

async function claude(args: Array<string>, cwd: string) {
  try {
    await run("claude", args, { cwd, env: getClaudeEnv() });
  } catch (error) {
    const isMissing = error instanceof Error && "code" in error && error.code === "ENOENT";

    if (isMissing) {
      throw new OperationError(MissingCli);
    }

    const reason = error instanceof Error ? error.message : String(error);
    throw new OperationError(`\`claude ${args.slice(0, 2).join(" ")}\` failed: ${reason}`);
  }
}

function createClaudeAuth(): McpAuth {
  return {
    supportsNoBrowser: true,
    async status(scope, names) {
      const result = await runStatusCommand("claude", ["mcp", "list"], {
        cwd: scope.root,
        env: getClaudeEnv(),
      });

      if (!result.ok) {
        return unknownStatuses(names, result.reason);
      }

      return parseClaudeMcpList(result.stdout, names);
    },
    async login(scope, name, options) {
      const args = ["mcp", "login", ...(options.noBrowser ? ["--no-browser"] : []), name];
      await runInteractiveLogin("claude", args, {
        cwd: scope.root,
        env: getClaudeEnv(),
        missingMessage: MissingCli,
      });
    },
  };
}

function parseClaudeMcpList(output: string, names: Array<string>) {
  const wanted = new Set(names);
  const statuses: Record<string, McpAuthStatus> = {};

  for (const rawLine of stripVTControlCharacters(output).split(/\r?\n/u)) {
    const line = rawLine.trim();
    const colon = line.indexOf(":");

    if (colon < 1) {
      continue;
    }

    const name = line.slice(0, colon).trim();

    if (!wanted.has(name)) {
      continue;
    }

    const rest = line.slice(colon + 1);
    const separator = rest.lastIndexOf(" - ");
    const tail = (separator === -1 ? rest : rest.slice(separator + 3)).trim();
    statuses[name] = classifyClaudeStatus(tail);
  }

  return statuses;
}

function classifyClaudeStatus(text: string): McpAuthStatus {
  const lower = text.toLowerCase();

  if (lower.includes("needs authentication") || lower.includes("needs auth")) {
    return { state: "needs-auth" };
  }

  if (lower.includes("pending approval")) {
    return { state: "pending-approval" };
  }

  if (lower.includes("connected") || text.includes("✓")) {
    return { state: "authenticated" };
  }

  if (
    lower.includes("failed") ||
    lower.includes("error") ||
    text.includes("✗") ||
    text.includes("✘")
  ) {
    const detail = text.replace(/^[✗✘!]\s*/u, "").trim();

    return { state: "error", detail: detail || "Failed to connect" };
  }

  if (text) {
    return { state: "unknown", detail: text };
  }

  return { state: "unknown" };
}

function render(server: McpServer): ConfigTable {
  if (!/^[A-Za-z0-9_-]+$/u.test(server.name)) {
    throw new OperationError(
      `claude-code cannot express MCP server name ${JSON.stringify(server.name)}. Use letters, digits, hyphens and underscores.`
    );
  }

  const text = (value: EnvValue, field: string) => formatValue(value, server.name, field);

  const table = (values: Record<string, EnvValue>, field: string) =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, text(value, `${field}.${key}`)])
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

/** Claude Code expands `${VAR}` itself, so a reference is written as it is in the manifest. */
function formatValue(value: EnvValue, name: string, field: string) {
  return formatEnvValue(value, {
    reference: (variable) => `\${${variable}}`,
    text: (literal) => {
      if (literal.includes("${")) {
        throw new OperationError(
          `claude-code cannot express the MCP server ${name}: ${field} holds a literal \`\${\`, which Claude Code would expand.`
        );
      }

      return literal;
    },
  });
}

/** Leaves an empty list or table out of the rendered entry. */
function withEntries(key: string, value: Array<string> | Record<string, string>) {
  return Object.keys(value).length === 0 ? {} : { [key]: value };
}

const ImportSchema = z.union([
  z.strictObject({
    type: z.literal("stdio").optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    type: z.enum(["http", "sse"]).optional(),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
  }),
]);

function importServer(server: HarnessServer) {
  const { type, ...entry } = parseImported(ImportSchema, server);

  return "url" in entry && type !== undefined && type !== "stdio"
    ? { ...entry, transport: type }
    : entry;
}

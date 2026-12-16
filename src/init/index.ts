import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { UsageError } from "#errors.ts";
import type { HarnessId } from "#harness/ids.ts";
import { describeHarnesses } from "#harness/ids.ts";
import { AllAdapters } from "#harness/registry.ts";
import { discoverImports } from "#init/discover.ts";
import type { ImportCandidate } from "#init/discover.ts";
import { displayPath } from "#ledger.ts";
import { parseManifest } from "#manifest/load.ts";
import type { McpEntry, SkillEntry } from "#manifest/schema.ts";
import { createServer } from "#mcp/entry.ts";
import { manifestPath, resolveScope } from "#scope.ts";
import type { Scope } from "#scope.ts";
import { Ui } from "#ui.ts";
import { isSameValue, isTable } from "#util/config-value.ts";
import type { ConfigValue } from "#util/config-value.ts";
import { readText } from "#util/read-text.ts";
import { setTomlValue } from "#util/toml-edit.ts";
import { readLocalPeer } from "#workspace.ts";

export interface InitOptions {
  global: boolean;
  agents: Array<HarnessId> | undefined;
  yes: boolean;
  dryRun: boolean;
  list: boolean;
  skills: Array<string> | undefined;
  mcp: Array<string> | undefined;
}

export async function initialize(options: InitOptions, cwd = process.cwd()) {
  const scope = resolveScope({ global: options.global, cwd });
  const file = manifestPath(scope);

  if (!options.list && (await readText(file)) !== undefined) {
    throw new UsageError(`${displayPath(file)} already exists.`);
  }

  const peer = await readLocalPeer(scope.root);
  const found = await discoverImports(scope, peer);
  Ui.info(`Detected agents: ${describeHarnesses(found.agents) || "None"}`);

  if (options.list) {
    listImports(found);

    return;
  }

  const interactive = Ui.isInteractive() && !options.yes;

  const selectedAgents = options.agents ?? (await chooseHarnesses(found.agents, interactive));
  requireImportChoice(options, found, interactive);

  const skills = await choose("skills", found.skills, options.skills, interactive);
  const mcp = await choose("MCP servers", found.mcp, options.mcp, interactive);

  const importEntry = (entry: SkillEntry | McpEntry) =>
    cleanEntry(options.agents === undefined ? entry : { ...entry, agents: undefined });

  let text = setTomlValue("", ["agents"], selectedAgents, { sectionDepth: 1 });

  for (const [name, entry] of combine(skills)) {
    text = setTomlValue(text, ["skills", name], importEntry(entry), { sectionDepth: 1 });
  }

  const servers = combine(mcp);
  validateMcpTargets(scope, servers, options.agents);

  for (const [name, entry] of servers) {
    text = setTomlValue(text, ["mcp", name], importEntry(entry), { sectionDepth: 2 });
  }

  parseManifest(text, { kind: "file", path: file });

  if (options.dryRun) {
    if (Ui.isJsonLedger()) {
      Ui.change({ action: "add", kind: "manifest", name: file, detail: text, planned: true });
    } else {
      Ui.print(text);
    }

    return;
  }

  await mkdir(path.dirname(file), { recursive: true });
  // Exclusive creation also protects a manifest created after discovery started.
  await writeFile(file, text, { flag: "wx", mode: 0o600 });

  if (Ui.isJsonLedger()) {
    Ui.change({ action: "add", kind: "manifest", name: file });

    return;
  }

  const harnesses = selectedAgents.length > 0 ? ` for ${describeHarnesses(selectedAgents)}` : "";
  Ui.info(`Created ${displayPath(file)}${harnesses}.`);

  if (skills.length > 0 || mcp.length > 0) {
    const sync = `arc sync${options.global ? " -g" : ""}`;
    Ui.hint(
      `Run ${Ui.code(sync)} to apply the selected imports. Use ${Ui.code("--force")} to replace unmanaged entries if sync reports a conflict.`
    );
  }
}

/** Discovery checks the original adapter. Explicit targets can use a different format. */
function validateMcpTargets(
  scope: Scope,
  servers: Map<string, McpEntry>,
  agents: Array<HarnessId> | undefined
) {
  if (agents === undefined || servers.size === 0) {
    return;
  }

  const targets = AllAdapters.filter((adapter) => agents.includes(adapter.id));

  for (const [name, entry] of servers) {
    const server = createServer(name, entry);

    for (const adapter of targets) {
      if (adapter.mcp.supportsScope?.(scope) === false) {
        throw new UsageError(
          `${adapter.id} requires global scope for MCP servers. Run arc init -g.`
        );
      }

      adapter.mcp.render(server);
    }
  }
}

async function chooseHarnesses(detected: Array<HarnessId>, interactive: boolean) {
  if (!interactive) {
    return detected;
  }

  const defaults = AllAdapters.flatMap((adapter) => (adapter.optIn ? [] : [adapter.id]));

  return await Ui.select(
    "Which harnesses should this manifest target?",
    detected.length > 0 ? detected : defaults,
    false
  );
}

function requireImportChoice(
  options: InitOptions,
  found: Awaited<ReturnType<typeof discoverImports>>,
  interactive: boolean
) {
  const hasImports = found.skills.length > 0 || found.mcp.length > 0;
  const hasSelection = options.skills !== undefined || options.mcp !== undefined;

  if (!interactive && !options.yes && !hasSelection && hasImports) {
    throw new UsageError(
      "Choose imports with --skill and --mcp, inspect them with --list, or use --yes to create without imports."
    );
  }
}

async function choose<Entry>(
  label: string,
  candidates: Array<ImportCandidate<Entry>>,
  requested: Array<string> | undefined,
  interactive: boolean
) {
  const names =
    requested ??
    (interactive && candidates.length > 0
      ? await Ui.select(
          `Which existing ${label} should be imported?`,
          candidates.map((candidate) => candidate.id),
          false
        )
      : []);

  const unknown = names.filter(
    (name) =>
      name !== "*" &&
      !candidates.some((candidate) => candidate.id === name || candidate.name === name)
  );

  if (unknown.length > 0) {
    throw new UsageError(
      `No importable ${label} named ${unknown.join(", ")}. Run arc init --list.`
    );
  }

  return candidates.filter(
    (candidate) =>
      names.includes("*") || names.includes(candidate.id) || names.includes(candidate.name)
  );
}

function combine<Entry extends SkillEntry | McpEntry>(candidates: Array<ImportCandidate<Entry>>) {
  const entries = new Map<string, Entry>();

  for (const candidate of candidates) {
    const previous = entries.get(candidate.name);

    if (previous === undefined) {
      entries.set(candidate.name, candidate.entry);
    } else {
      const oldEntry = cleanEntry({ ...previous, agents: undefined });
      const newEntry = cleanEntry({ ...candidate.entry, agents: undefined });

      if (!isSameValue(oldEntry, newEntry)) {
        throw new UsageError(
          `Conflicting imports for ${candidate.name}. Select one origin:name with --skill or --mcp.`
        );
      }

      entries.set(candidate.name, {
        ...previous,
        agents: [...new Set([...(previous.agents ?? []), ...(candidate.entry.agents ?? [])])],
      });
    }
  }

  return entries;
}

function cleanEntry(entry: Record<string, ConfigValue | undefined>) {
  return Object.fromEntries(
    Object.entries(entry).flatMap(([key, value]) => {
      if (value === undefined || (Array.isArray(value) && value.length === 0)) {
        return [];
      }

      return isTable(value) && Object.keys(value).length === 0 ? [] : [[key, value] as const];
    })
  );
}

function listImports(found: Awaited<ReturnType<typeof discoverImports>>) {
  if (Ui.isJsonLedger()) {
    Ui.json({
      agents: found.agents,
      skills: found.skills.map(({ id }) => id),
      mcp: found.mcp.map(({ id }) => id),
    });

    return;
  }

  for (const skill of found.skills) {
    Ui.print(`skill ${skill.id}`);
  }

  for (const server of found.mcp) {
    Ui.print(`mcp ${server.id}`);
  }
}

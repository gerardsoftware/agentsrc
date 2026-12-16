import { unlink } from "node:fs/promises";

import { OperationError, UsageError } from "#errors.ts";
import { resolveLayers } from "#manifest/extends.ts";
import { parseManifest } from "#manifest/load.ts";
import { mergeLayers } from "#manifest/merge.ts";
import type { McpEntry, SkillEntry } from "#manifest/schema.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";
import { isTable } from "#util/config-value.ts";
import type { ConfigValue } from "#util/config-value.ts";
import { readText } from "#util/read-text.ts";
import { parseToml, removeTomlValue, setTomlValue } from "#util/toml-edit.ts";
import type { Workspace } from "#workspace.ts";

/** The two tables of the manifest that hold named entries. */
export type EntryTable = "skills" | "mcp";

// A skill is one line under `[skills]`. An MCP server is its own `[mcp.<name>]` section.
const SectionDepth = { mcp: 2, skills: 1 } as const;

/** Adds an entry to the manifest at `file`. Creates the manifest when there is none. */
export async function addManifestEntry(
  file: string,
  table: EntryTable,
  name: string,
  entry: SkillEntry | McpEntry,
  options: { force: boolean }
) {
  const change = await prepareManifestEntries(file, table, [{ name, entry }], options);
  await writeFileAtomic(file, change.text);
}

/** Validates a batch and renders one edit without changing the manifest. */
export async function prepareManifestEntries(
  file: string,
  table: EntryTable,
  entries: Array<{ name: string; entry: SkillEntry | McpEntry }>,
  options: {
    force: boolean;
    selectReplacements?: (conflicts: Array<string>) => Promise<Array<string>>;
  }
) {
  const original = await readText(file);
  let text = original ?? "";
  const names = new Set<string>();

  for (const { name } of entries) {
    if (names.has(name)) {
      throw new UsageError(`Multiple selected entries use the name ${table}.${name}.`);
    }

    names.add(name);
  }

  const existing = parseToml(text, file)[table];

  const conflicts =
    !options.force && isTable(existing)
      ? [...names].filter((name) => Object.hasOwn(existing, name))
      : [];

  const [first] = conflicts;
  let approved: Array<string> = [];

  if (first !== undefined) {
    if (options.selectReplacements === undefined) {
      throw new UsageError(
        `${file} already has the entry ${table}.${first}. Use --force to replace it.`
      );
    }

    approved = await options.selectReplacements(conflicts);
  }

  const replaced = new Set(approved);
  const skipped = new Set(conflicts.filter((name) => !replaced.has(name)));

  for (const { name, entry } of entries) {
    if (skipped.has(name)) {
      continue;
    }

    text = setTomlValue(text, [table, name], toTomlValue(table, entry), {
      sectionDepth: SectionDepth[table],
    });
  }

  parseManifest(text, { kind: "file", path: file });

  return { file, original, replaced, skipped, text };
}

export type ManifestChange = Awaited<ReturnType<typeof prepareManifestEntries>>;

/** Remove own declarations and mask any parent entries that would otherwise reappear. */
export async function prepareManifestRemoval(
  workspace: Pick<Workspace, "manifestFile" | "remoteHashes">,
  table: EntryTable,
  names: Array<string>
): Promise<ManifestChange> {
  const { manifestFile: file, remoteHashes } = workspace;
  const original = await readText(file);
  const { layers } = await resolveLayers(file, remoteHashes, "lock");
  const inherited = mergeLayers(layers.slice(0, -1))[table];
  let text = original ?? "";

  for (const name of new Set(names)) {
    if (hasEntry(text, file, table, name)) {
      text = removeTomlValue(text, [table, name]);
    }

    if (Object.hasOwn(inherited, name)) {
      text = setTomlValue(text, [table, name], false, { sectionDepth: SectionDepth[table] });
    }
  }

  parseManifest(text, { kind: "file", path: file });

  return { file, original, text, replaced: new Set(), skipped: new Set() };
}

/** Commits a prepared edit; a failed apply restores the original manifest. */
export async function commitManifestChange(
  workspace: Workspace,
  change: ManifestChange,
  apply: () => Promise<void>
) {
  if ((await readText(change.file)) !== change.original) {
    throw new OperationError(`${change.file} changed during this command. Run the command again.`);
  }

  await writeFileAtomic(change.file, change.text);

  try {
    await apply();
  } catch (error) {
    // A partial first install can leave managed entries in the lock. Keep an empty shared
    // manifest so a retry can adopt them or sync can remove them.
    const { lock, scope } = workspace;
    const hasManagedEntries = lock.skills.length > 0 || Object.keys(lock.mcp).length > 0;

    await (change.original === undefined && (scope.local || !hasManagedEntries)
      ? unlink(change.file)
      : writeFileAtomic(change.file, change.original ?? ""));

    throw error;
  }
}

function hasEntry(text: string, file: string, table: EntryTable, name: string) {
  const entries = parseToml(text, file)[table];

  return isTable(entries) && entries[name] !== undefined;
}

function toTomlValue(table: EntryTable, entry: SkillEntry | McpEntry): ConfigValue {
  const isSourceOnly = table === "skills" && "source" in entry && Object.keys(entry).length === 1;

  if (isSourceOnly) {
    return entry.source;
  }

  return Object.fromEntries(
    Object.entries(entry).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))
  );
}

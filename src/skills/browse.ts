import { existsSync } from "node:fs";
import path from "node:path";

import type { BrowseEntry } from "#interactive/browse.ts";
import type { ListEntry } from "#interactive/panel.ts";
import { skillsDir } from "#scope.ts";
import { parseFrontmatter, sanitizeMetadata } from "#skills/discover.ts";
import { describeSkillRow, getListedRows, getSkillRows } from "#skills/index.ts";
import type { SkillRow } from "#skills/index.ts";
import { readText } from "#util/read-text.ts";
import type { Workspace } from "#workspace.ts";

/** The entries of `skills list -i`, with their descriptions and installed files. */
export async function getSkillEntries(
  shared: Workspace,
  local: Workspace | undefined
): Promise<Array<BrowseEntry>> {
  const rows = await getListedRows(shared, local);

  return await Promise.all(
    rows.map(async (row) => {
      const dir = path.join(skillsDir(shared.scope), row.name);
      const file = path.join(dir, "SKILL.md");
      const isInstalled = existsSync(file);
      const description = await readDescription(file);
      const item = describeSkillRow(row, shared, true);

      return {
        name: row.name,
        status: item.status?.text,
        description,
        fields: [...item.fields, ["Path", item.location]] satisfies Array<[string, string]>,
        file: isInstalled ? file : undefined,
        fileLabel: "edit",
        folder: isInstalled ? dir : undefined,
        workspace: getOwner(row, shared, local),
        canUpdate: true,
      };
    })
  );
}

/** The skills that `update -i` and `remove -i` offer: the ones the workspace's manifests declare. */
export async function getSkillChoices(workspace: Workspace): Promise<Array<ListEntry>> {
  const rows = await getSkillRows(workspace);

  return await Promise.all(
    rows
      .filter((row) => row.status !== "untracked")
      .map(async (row) => ({
        name: row.name,
        status: describeStatus(row),
        description: await readDescription(
          path.join(skillsDir(workspace.scope), row.name, "SKILL.md")
        ),
      }))
  );
}

/** The layer whose manifest declares the skill. An untracked skill has none. */
function getOwner(row: SkillRow, shared: Workspace, local: Workspace | undefined) {
  if (row.status === "untracked") {
    return;
  }

  return row.local ? local : shared;
}

const SkillStatusTexts: Record<SkillRow["status"], string | undefined> = {
  ok: undefined,
  modified: "Modified",
  missing: "Missing",
  untracked: "Untracked",
};

/** A status that needs attention, such as "Modified". */
function describeStatus(row: SkillRow) {
  return SkillStatusTexts[row.status];
}

/**
 * The `description` of an installed `SKILL.md`. Unset when the skill is missing, has none, or its
 * frontmatter does not parse: the user may be opening the list to fix it.
 */
async function readDescription(file: string) {
  const text = await readText(file);
  let description: string | undefined;

  try {
    description = text === undefined ? undefined : parseFrontmatter(text).data?.description;
  } catch {
    // Invalid YAML leaves the description unset.
  }

  return description === undefined ? undefined : sanitizeMetadata(description);
}

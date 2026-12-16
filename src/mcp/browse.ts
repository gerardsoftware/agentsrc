import { existsSync } from "node:fs";

import type { BrowseEntry } from "#interactive/browse.ts";
import type { ListEntry } from "#interactive/panel.ts";
import { describeServerRow, getListedRows } from "#mcp/index.ts";
import type { Workspace } from "#workspace.ts";

/** The entries of `mcp list -i`. The editor action opens the manifest that declares the server. */
export async function getServerEntries(
  shared: Workspace,
  local: Workspace | undefined
): Promise<Array<BrowseEntry>> {
  const rows = await getListedRows(shared, local);

  return rows.map(({ row, isLocal }) => {
    const item = describeServerRow(row, isLocal, shared);
    const layer = isLocal ? local : shared;
    const owner = row.status === "untracked" ? undefined : layer;
    const manifest = row.declaredIn !== undefined && existsSync(row.declaredIn);

    return {
      name: row.name,
      status: item.status?.text,
      // A server has no description; its source tells servers apart and can be searched.
      description: item.location,
      fields: item.fields,
      file: manifest ? row.declaredIn : undefined,
      fileLabel: "edit manifest",
      folder: undefined,
      workspace: owner,
      canUpdate: owner !== undefined && isPackageServer(owner, row.name),
    };
  });
}

/**
 * The servers that `update -i` and `remove -i` offer: the ones the workspace's manifests declare.
 * Only a server from a package has versions to update.
 */
export function getServerChoices(
  workspace: Workspace,
  action: "update" | "remove"
): Array<ListEntry> {
  return Object.entries(workspace.manifest.mcp)
    .filter(([name]) => action === "remove" || isPackageServer(workspace, name))
    .map(([name, declared]) => ({
      name,
      status: undefined,
      description: "package" in declared.entry ? declared.entry.package : undefined,
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

function isPackageServer(workspace: Workspace, name: string) {
  const entry = workspace.manifest.mcp[name]?.entry;

  return entry !== undefined && "package" in entry;
}

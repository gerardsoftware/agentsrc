import { defineCommand } from "@crustjs/core";

import {
  assertCanPrompt,
  CommonFlagDefs,
  shouldConfirmRemoval,
  InteractiveFlagDef,
  JsonFlagDef,
  openLocalLayer,
  openWorkspace,
} from "#commands/flags.ts";
import { getServerEntries } from "#mcp/browse.ts";
import { listServers, removeServers, updateServers } from "#mcp/index.ts";
import { Ui } from "#ui.ts";

export const ListCommand = defineCommand(
  "list",
  {
    aliases: ["ls"],
    description: "List MCP servers and their status. Includes the local manifest.",
  },
  (command) =>
    command
      .flags({ ...CommonFlagDefs, ...JsonFlagDef, ...InteractiveFlagDef })
      .action(async ({ flags }) => {
        if (flags.json) {
          Ui.quiet();
        }

        if (flags.interactive) {
          assertCanPrompt("mcp list -i");
        }

        const shared = await openWorkspace(flags);
        const local = await openLocalLayer(shared);
        const entries = flags.interactive ? await getServerEntries(shared, local) : [];

        const reload = async () => {
          const reloaded = await openWorkspace(flags);

          return await getServerEntries(reloaded, await openLocalLayer(reloaded));
        };

        if (entries.length === 0) {
          await listServers(shared, local, { json: flags.json ?? false });

          return;
        }

        const title = shared.scope.kind === "global" ? "Global MCP Servers" : "Project MCP Servers";

        // The panel loads only for browsing, so other commands start without it.
        const { browse } = await import("#interactive/browse.ts");

        const choice = await browse({
          title,
          entries,
          reload,
          confirmRemoval: shouldConfirmRemoval(shared),
        });

        if (choice === undefined) {
          return;
        }

        // The chosen change runs as `update` or `remove` would, with the same output.
        Ui.configureLedger(flags["dry-run"] ?? false, false, false);

        const apply = choice.action === "update" ? updateServers : removeServers;
        await apply(choice.workspace, [choice.name]);
      })
);

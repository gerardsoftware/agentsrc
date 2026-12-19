import { defineCommand } from "crustjs";

import {
  assertCanPrompt,
  chooseNames,
  CommonFlagDefs,
  InteractiveFlagDef,
  MutationFlagDefs,
  startMutation,
  LocalFlagDef,
  openWorkspace,
} from "#commands/flags.ts";
import { UsageError } from "#errors.ts";
import { getServerChoices } from "#mcp/browse.ts";
import { updateServers } from "#mcp/index.ts";

export const UpdateCommand = defineCommand(
  "update",
  { aliases: ["up"], description: "Move package servers to the newest version in range" },
  (command) =>
    command
      .args({
        description: "Servers to update. Default: all.",
        name: "names",
        type: "string",
        variadic: true,
      })
      .flags({ ...CommonFlagDefs, ...MutationFlagDefs, ...LocalFlagDef, ...InteractiveFlagDef })
      .action(async ({ args, flags }) => {
        startMutation(flags);
        const names = args.names ?? [];

        if (!flags.interactive) {
          await updateServers(await openWorkspace(flags), names);

          return;
        }

        if (names.length > 0) {
          throw new UsageError("Name servers or use -i, not both.");
        }

        assertCanPrompt("mcp update -i");
        const workspace = await openWorkspace(flags);

        const chosen = await chooseNames(workspace, {
          title: "Update MCP Servers",
          verb: "update",
          empty: "No MCP servers from a package to update.",
          entries: getServerChoices(workspace, "update"),
        });

        if (chosen.length > 0) {
          await updateServers(workspace, chosen);
        }
      })
);

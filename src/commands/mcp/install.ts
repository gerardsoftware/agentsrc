import { defineCommand } from "@crustjs/core";

import {
  CommonFlagDefs,
  MutationFlagDefs,
  startMutation,
  InstallFlagDefs,
  LocalFlagDef,
  openLocalLayer,
  openWorkspace,
  preflightServers,
  pruneLocalLayer,
} from "#commands/flags.ts";
import { AddServerFlagDefs, toAddRequest } from "#commands/mcp/add.ts";
import { UsageError } from "#errors.ts";
import { addServer, installServers } from "#mcp/index.ts";
import { parseAddRequest } from "#mcp/spec.ts";
import { withLocalState } from "#workspace.ts";

export const InstallCommand = defineCommand(
  "install",
  {
    aliases: ["i"],
    description: "Install MCP servers from the manifest. Pass a server to add it first.",
  },
  (command) =>
    command
      .args({ description: "A server to add first", name: "spec", type: "string" })
      .flags({
        ...CommonFlagDefs,
        ...MutationFlagDefs,
        ...LocalFlagDef,
        ...InstallFlagDefs,
        ...AddServerFlagDefs,
      })
      .action(async ({ args, flags, rawArgs }) => {
        startMutation(flags);
        const force = flags.force ?? false;

        if (args.spec === undefined) {
          if (flags.local === true) {
            throw new UsageError(
              "--local needs a server. Without one, install applies both manifests in the selected scope."
            );
          }

          const shared = await openWorkspace(flags);

          // No other run changes the local layer between the preflight and the steps it checked.
          await withLocalState(shared, async () => {
            await pruneLocalLayer(shared, { mcp: true, skills: false });
            // A local server that cannot be written stops the run before the shared one is removed.
            await preflightServers(shared, { force });
            await installServers(shared, { force });
            const local = await openLocalLayer(shared);

            if (local !== undefined) {
              await installServers(local, { force });
            }
          });

          return;
        }

        // Adding edits the manifest, so it is never a frozen run.
        const workspace = await openWorkspace({ ...flags, "frozen-lockfile": false });
        const server = parseAddRequest(toAddRequest(args.spec, rawArgs, flags));
        await addServer(workspace, server, { force });
      })
);

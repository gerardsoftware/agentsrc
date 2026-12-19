import { defineCommand } from "crustjs";

import {
  NegatableFlag,
  CommonFlagDefs,
  JsonFlagDef,
  openLocalLayer,
  openWorkspace,
} from "#commands/flags.ts";
import { authServers } from "#mcp/auth.ts";
import { Ui } from "#ui.ts";

export const AuthCommand = defineCommand(
  "auth",
  {
    aliases: ["login"],
    description:
      "Check MCP authentication status and authenticate remote servers across supported harnesses",
  },
  (command) =>
    command
      .args({
        description: "MCP server names to authenticate. Omit to cover all remote servers.",
        name: "names",
        type: "string",
        variadic: true,
      })
      .flags({
        ...CommonFlagDefs,
        ...JsonFlagDef,
        browser: {
          default: true,
          description:
            "Open a browser for authentication where supported (use --no-browser to print the URL)",
          type: "boolean",
        },
        force: {
          description: "Re-authenticate even if a harness already reports authenticated",
          ...NegatableFlag,
        },
        status: {
          description: "Only check and display authentication status without logging in",
          ...NegatableFlag,
        },
      })
      .action(async ({ args, flags }) => {
        if (flags.json) {
          Ui.quiet();
        } else {
          Ui.frame();
        }

        const shared = await openWorkspace(flags);
        const local = await openLocalLayer(shared);

        await authServers(shared, local, args.names ?? [], {
          dryRun: flags["dry-run"] ?? false,
          force: flags.force ?? false,
          json: flags.json ?? false,
          noBrowser: flags.browser === false,
          statusOnly: flags.status ?? false,
        });
      })
);

import { defineCommand } from "crustjs";

import { NegatableFlag, CommonFlagDefs, JsonFlagDef, parseAgents } from "#commands/flags.ts";
import { initialize } from "#init/index.ts";
import { Ui } from "#ui.ts";

export const InitCommand = defineCommand(
  "init",
  { description: "Create agents.toml and choose existing skills and MCP servers to import" },
  (command) =>
    command
      .flags({
        ...CommonFlagDefs,
        ...JsonFlagDef,
        skill: {
          type: "string",
          multiple: true,
          short: "s",
          description: "Import a skill name or origin:name; '*' selects all",
        },
        mcp: {
          type: "string",
          multiple: true,
          description: "Import an MCP name or harness:name; '*' selects all",
        },
        list: {
          ...NegatableFlag,
          short: "l",
          description: "Show detected harnesses and import candidates without writing",
        },
      })
      .action(async ({ flags }) => {
        if (flags.json && flags.list) {
          Ui.quiet();
        } else if (flags.json) {
          Ui.configureLedger(flags["dry-run"] ?? false, true, false);
        }

        await initialize({
          global: flags.global ?? false,
          agents: parseAgents(flags.agent),
          yes: flags.yes ?? false,
          dryRun: flags["dry-run"] ?? false,
          list: flags.list ?? false,
          skills: flags.skill,
          mcp: flags.mcp,
        });
      })
);

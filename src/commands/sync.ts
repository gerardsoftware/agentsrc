import { defineCommand } from "crustjs";

import {
  NegatableFlag,
  CommonFlagDefs,
  MutationFlagDefs,
  startMutation,
  InstallFlagDefs,
  openLocalLayer,
  openWorkspace,
  preflightServers,
  pruneLocalLayer,
} from "#commands/flags.ts";
import { installServers } from "#mcp/index.ts";
import { hasEntry } from "#scope.ts";
import { withSkillInstalls } from "#skills/index.ts";
import { Ui } from "#ui.ts";
import { hasLocalLayer } from "#workspace.ts";

export const SyncCommand = defineCommand(
  "sync",
  {
    aliases: ["install"],
    description:
      "Install skills, then MCP servers, from the manifest. Includes the local manifest.",
  },
  (command) =>
    command
      .flags({
        ...CommonFlagDefs,
        ...MutationFlagDefs,
        ...InstallFlagDefs,
        ci: { ...NegatableFlag, description: "Use --no-ci to skip sync when CI is set." },
        update: {
          ...NegatableFlag,
          description: "Use --no-update to skip checking for skill updates.",
        },
      })
      .action(async ({ flags }) => {
        startMutation(flags);

        const syncSetting = process.env.AGENTS_SYNC ?? "";

        if (["0", "false", "no"].includes(syncSetting.toLowerCase())) {
          Ui.info(`Skipping sync because AGENTS_SYNC=${syncSetting}.`);

          return;
        }

        if (flags.ci === false && process.env.CI) {
          Ui.info("Skipping sync because CI is set and --no-ci was passed.");

          return;
        }

        const shared = await openWorkspace(flags);

        if (
          !hasEntry(shared.manifestFile) &&
          !shared.hasLock &&
          !hasLocalLayer(shared.scope.root)
        ) {
          Ui.info(`No manifest found. Run arc init${flags.global ? " -g" : ""} to create one.`);

          return;
        }

        const options = { force: flags.force ?? false, checkUpdates: flags.update ?? true };

        // No other run changes the local layer between the preflight and the steps it checked.
        await withSkillInstalls(shared, async (installSkills) => {
          await pruneLocalLayer(shared, { mcp: true, skills: true });
          const removedSkills = await installSkills(shared, options);
          // A local server that cannot be written stops the run before the shared one is removed.
          await preflightServers(shared, options);
          await installServers(shared, options);
          // The local layer is read after the shared install, so it sees the shared names as they are now.
          const local = await openLocalLayer(shared, removedSkills);

          if (local !== undefined) {
            await installSkills(local, options);
            await installServers(local, options);
          }
        });
      })
);

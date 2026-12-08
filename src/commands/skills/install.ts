import { defineCommand } from "@crustjs/core";

import {
  CommonFlagDefs,
  MutationFlagDefs,
  startMutation,
  InstallFlagDefs,
  LocalFlagDef,
  openLocalLayer,
  openWorkspace,
  pruneLocalLayer,
} from "#commands/flags.ts";
import { AddSkillFlagDefs, toAddOptions } from "#commands/skills/add.ts";
import { UsageError } from "#errors.ts";
import { addSkills, installSkills } from "#skills/index.ts";
import { withLocalState } from "#workspace.ts";

export const InstallCommand = defineCommand(
  "install",
  {
    aliases: ["i"],
    description: "Install skills from the manifest. With an argument, the same as `add`.",
  },
  (command) =>
    command
      .args({ description: "A source to add first", name: "source", type: "string" })
      .flags({
        ...CommonFlagDefs,
        ...MutationFlagDefs,
        ...LocalFlagDef,
        ...InstallFlagDefs,
        ...AddSkillFlagDefs,
      })
      .action(async ({ args, flags }) => {
        if (!flags.list || flags.json) {
          startMutation(flags);
        }

        if (flags.json && flags.list) {
          throw new UsageError("--json reports changes and cannot be used with --list.");
        }

        if (args.source === undefined) {
          if (flags.local === true) {
            throw new UsageError(
              "--local needs a source. Without one, install applies both manifests in the selected scope."
            );
          }

          const options = { force: flags.force ?? false };
          const shared = await openWorkspace(flags);

          // No other run changes the local layer between the steps.
          await withLocalState(shared, async () => {
            await pruneLocalLayer(shared, { mcp: false, skills: true });
            const removedSkills = await installSkills(shared, options);
            const local = await openLocalLayer(shared, removedSkills);

            if (local !== undefined) {
              await installSkills(local, options);
            }
          });

          return;
        }

        // Adding edits the manifest, so it is never a frozen run.
        const workspace = await openWorkspace({ ...flags, "frozen-lockfile": false });
        await addSkills(workspace, args.source, toAddOptions(flags));
      })
);

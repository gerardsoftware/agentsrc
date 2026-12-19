import { defineCommand } from "crustjs";

import {
  chooseNames,
  CommonFlagDefs,
  InteractiveFlagDef,
  MutationFlagDefs,
  startMutation,
  LocalFlagDef,
  openWorkspace,
  assertCanPrompt,
  canPrompt,
} from "#commands/flags.ts";
import { UsageError } from "#errors.ts";
import { getSkillChoices } from "#skills/browse.ts";
import { removeSkills } from "#skills/index.ts";

export const RemoveCommand = defineCommand(
  "remove",
  { aliases: ["rm", "uninstall"], description: "Remove skills from the manifest and harnesses" },
  (command) =>
    command
      .args({ description: "Skills to remove", name: "names", type: "string", variadic: true })
      .flags({ ...CommonFlagDefs, ...MutationFlagDefs, ...LocalFlagDef, ...InteractiveFlagDef })
      .action(async ({ args, flags }) => {
        startMutation(flags);
        const names = args.names ?? [];

        if (names.length > 0 && flags.interactive) {
          throw new UsageError("Name skills or use -i, not both.");
        }

        if (names.length > 0) {
          await removeSkills(await openWorkspace(flags), names);

          return;
        }

        // Without names, a terminal offers the list, and `--yes` only skips its confirmation. A script
        // without a terminal still gets the usage error.
        if (!flags.interactive && !canPrompt()) {
          throw new UsageError("`skills remove` needs at least one skill name, or -i.");
        }

        assertCanPrompt("skills remove -i");
        const workspace = await openWorkspace(flags);

        const chosen = await chooseNames(workspace, {
          title: "Remove Skills",
          verb: "remove",
          empty: "No skills to remove.",
          entries: await getSkillChoices(workspace),
        });

        if (chosen.length > 0) {
          await removeSkills(workspace, chosen);
        }
      })
);

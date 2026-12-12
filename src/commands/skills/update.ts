import { defineCommand } from "@crustjs/core";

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
import { getSkillChoices } from "#skills/browse.ts";
import { updateSkills } from "#skills/index.ts";

export const UpdateCommand = defineCommand(
  "update",
  {
    aliases: ["up"],
    description: "Check upstream and update changed skills and their commit pins",
  },
  (command) =>
    command
      .args({
        description: "Skills to update. Default: all.",
        name: "names",
        type: "string",
        variadic: true,
      })
      .flags({ ...CommonFlagDefs, ...MutationFlagDefs, ...LocalFlagDef, ...InteractiveFlagDef })
      .action(async ({ args, flags }) => {
        startMutation(flags);
        const names = args.names ?? [];

        if (!flags.interactive) {
          await updateSkills(await openWorkspace(flags), names);

          return;
        }

        if (names.length > 0) {
          throw new UsageError("Name skills or use -i, not both.");
        }

        assertCanPrompt("skills update -i");
        const workspace = await openWorkspace(flags);

        const chosen = await chooseNames(workspace, {
          title: "Update Skills",
          verb: "update",
          empty: "No skills to update.",
          entries: await getSkillChoices(workspace),
        });

        if (chosen.length > 0) {
          await updateSkills(workspace, chosen);
        }
      })
);

import { defineCommand } from "@crustjs/core";

import {
  assertCanPrompt,
  CommonFlagDefs,
  shouldConfirmRemoval,
  InteractiveFlagDef,
  ListFlagDefs,
  openLocalLayer,
  openWorkspace,
} from "#commands/flags.ts";
import { getSkillEntries } from "#skills/browse.ts";
import { listSkills, removeSkills, updateSkills } from "#skills/index.ts";
import { Ui } from "#ui.ts";

export const ListCommand = defineCommand(
  "list",
  {
    aliases: ["ls"],
    description: "List skills and their status. Includes the local manifest.",
  },
  (command) =>
    command
      .flags({ ...CommonFlagDefs, ...ListFlagDefs, ...InteractiveFlagDef })
      .action(async ({ flags }) => {
        if (flags.json) {
          Ui.quiet();
        }

        if (flags.interactive) {
          assertCanPrompt("skills list -i");
        }

        const shared = await openWorkspace(flags);
        const local = await openLocalLayer(shared);
        const entries = flags.interactive ? await getSkillEntries(shared, local) : [];

        const reload = async () => {
          const reloaded = await openWorkspace(flags);

          return await getSkillEntries(reloaded, await openLocalLayer(reloaded));
        };

        if (entries.length === 0) {
          await listSkills(shared, local, {
            json: flags.json ?? false,
            verbose: flags.verbose ?? false,
          });

          return;
        }

        const title = shared.scope.kind === "global" ? "Global Skills" : "Project Skills";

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
        Ui.configureLedger(flags["dry-run"] ?? false, false, flags.verbose ?? false);

        const apply = choice.action === "update" ? updateSkills : removeSkills;
        await apply(choice.workspace, [choice.name]);
      })
);

import { Crust, CrustError, defineExtension } from "crustjs";
import { didYouMean, help, version } from "crustjs/extensions";

import { GuideCommand } from "#commands/guide.ts";
import { InitCommand } from "#commands/init.ts";
import { McpCommand } from "#commands/mcp/index.ts";
import { SkillsCommand } from "#commands/skills/index.ts";
import { SyncCommand } from "#commands/sync.ts";
import { UsageCommand } from "#commands/usage.ts";
import { ReportedError } from "#errors.ts";
import { Ui } from "#ui.ts";

import packageJson from "../package.json" with { type: "json" };

const ReportErrors = defineExtension("agentsrc:errors").onError(
  (failure, { argv, commandPath, stderr }) => {
    const [, command, action] = commandPath;
    const json = hasFlag(argv, "json");

    if (failure instanceof CrustError && !json) {
      if (failure.is("COMMAND_NOT_FOUND")) {
        const available = failure.details.available.join(", ");

        return () => stderr(`${failure.message}\n\nAvailable commands: ${available}`);
      }

      return () => stderr(`Error: ${failure.message}`);
    }

    const message = failure instanceof Error ? failure.message : String(failure);

    return () => {
      if (command === "guide" && json) {
        Ui.json({ errors: [message] });

        return;
      }

      if (failure instanceof CrustError) {
        if (command === "usage") {
          reportUsageError(action, message);

          return;
        }

        Ui.configureLedger(hasFlag(argv, "dry-run"), true, false);
      }

      if (!Ui.finishChanges(message) && !(failure instanceof ReportedError)) {
        Ui.error(message);
      }
    };
  }
);

export const App = new Crust("arc", {
  description: "Install agent skills and MCP servers from one manifest into every AI harness",
  version: packageJson.version,
})
  .extend(ReportErrors, help(), version(), didYouMean())
  .add(InitCommand, SyncCommand, SkillsCommand, McpCommand, UsageCommand, GuideCommand);

/** Even unknown commands and groups without these flags report JSON. Ignore server arguments. */
function hasFlag(argv: ReadonlyArray<string>, name: string) {
  const end = argv.indexOf("--");
  const flags = end === -1 ? argv : argv.slice(0, end);

  return flags.lastIndexOf(`--${name}`) > flags.lastIndexOf(`--no-${name}`);
}

function reportUsageError(action: string | undefined, message: string) {
  if (action === "reset") {
    Ui.json({ success: false, outcome: "error", requestId: null, errors: [message] });
  } else {
    Ui.json({ providers: [], errors: [{ provider: null, message }] });
  }
}

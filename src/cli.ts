import { Crust, CrustError, defineExtension, defineExtensionId } from "@crustjs/core";
import { didYouMean, help, version } from "@crustjs/extensions";

import { GuideCommand } from "#commands/guide.ts";
import { InitCommand } from "#commands/init.ts";
import { createMcpCommand } from "#commands/mcp/index.ts";
import { SkillsCommand } from "#commands/skills/index.ts";
import { SyncCommand } from "#commands/sync.ts";
import { UsageCommand } from "#commands/usage.ts";
import { ReportedError, UsageError } from "#errors.ts";
import { Ui } from "#ui.ts";

import packageJson from "../package.json" with { type: "json" };

const UsageExitCode = 2;
const UsageErrorCodes = new Set(["COMMAND_NOT_FOUND", "PARSE", "VALIDATION"]);

/**
 * Runs the CLI and returns its exit code: 0 for success, 1 for a failed operation, 2 for invalid
 * usage or an invalid manifest.
 */
export async function runCli(argv: Array<string>) {
  let isUsageFailure = false;

  // Crust reports every failure as exit code 1. This hook sees the error first, so the CLI can
  // tell invalid usage apart. Let Crust render its own parse errors and suggestions.
  const exitCode = defineExtension(defineExtensionId("agentsrc/exit-code")).onError(
    (failure, context) => {
      isUsageFailure =
        failure instanceof UsageError ||
        (failure instanceof CrustError && UsageErrorCodes.has(failure.code));

      const message = failure instanceof Error ? failure.message : String(failure);

      if (context.commandPath[1] === "guide" && hasFlag(argv, "json")) {
        Ui.json({ errors: [message] });

        return true;
      }

      if (failure instanceof CrustError && hasFlag(argv, "json")) {
        const [, command, action] = context.commandPath;

        if (command === "usage") {
          reportUsageError(action, message);

          return true;
        }

        Ui.configureLedger(hasFlag(argv, "dry-run"), true, false);
      }

      if (Ui.finishChanges(message)) {
        return true;
      }

      if (failure instanceof ReportedError) {
        return true;
      }

      if (failure instanceof Error && !(failure instanceof CrustError)) {
        Ui.error(failure.message);

        return true;
      }
    }
  );

  const app = new Crust("arc", {
    description: "Install agent skills and MCP servers from one manifest into every AI harness",
    version: packageJson.version,
  })
    .extend(exitCode, help(), version(), didYouMean())
    .add(
      InitCommand,
      SyncCommand,
      SkillsCommand,
      createMcpCommand(argv),
      UsageCommand,
      GuideCommand
    );

  const code = await Ui.withLedger(async () => {
    const result = await app.execute({ argv });
    Ui.finishChanges(result === 0 ? undefined : "Command failed.");

    return result;
  });

  return isUsageFailure ? UsageExitCode : code;
}

/** Parse failures have no validated flags. Exclude arguments passed to a server command. */
function hasFlag(argv: Array<string>, name: string) {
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

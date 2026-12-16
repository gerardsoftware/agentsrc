import { defineCommand } from "@crustjs/core";

import { JsonFlagDef } from "#commands/flags.ts";
import { UsageError } from "#errors.ts";
import { Ui } from "#ui.ts";

import ci from "../../docs/ci.md" with { type: "text" };
import configuration from "../../docs/configuration.md" with { type: "text" };
import mcp from "../../docs/mcp.md" with { type: "text" };
import setup from "../../docs/setup.md" with { type: "text" };
import skills from "../../docs/skills.md" with { type: "text" };
import usage from "../../docs/usage.md" with { type: "text" };

const References = [
  {
    name: "setup",
    description: "Project setup and Git hooks",
    content: setup,
  },
  { name: "skills", description: "Local and remote skills", content: skills },
  { name: "mcp", description: "MCP servers and authentication", content: mcp },
  {
    name: "configuration",
    description: "Scopes, agents, and shared manifests",
    content: configuration,
  },
  { name: "ci", description: "CI checks and sync options", content: ci },
  { name: "usage", description: "Account limits and banked resets", content: usage },
];

function readGuide(topic: string | undefined) {
  if (topic === undefined) {
    const index = References.map(({ name, description }) => `- \`${name}\` — ${description}`);

    return {
      name: "core",
      content: `# agentsrc\n\nRun \`arc guide <name>\` to read a reference.\n\n${index.join("\n")}`,
    };
  }

  const reference = References.find(({ name }) => name === topic);

  if (!reference) {
    throw new UsageError(
      `Unknown reference "${topic}". Run arc guide to see available references.`
    );
  }

  return reference;
}

export const GuideCommand = defineCommand(
  "guide",
  { description: "List or read built-in references" },
  (command) =>
    command
      .args({
        name: "topic",
        type: "string",
        description: References.map(({ name }) => name).join(", "),
      })
      .flags(JsonFlagDef)
      .action(({ args, flags }) => {
        const guide = readGuide(args.topic);

        if (flags.json) {
          Ui.json(guide);

          return;
        }

        Ui.print(guide.content.trim());
      })
);

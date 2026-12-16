import { expect, test } from "bun:test";

import {
  Adapters,
  AllSkillAdapters,
  detectHarnesses,
  hasSkills,
  selectAdapters,
  selectSkillAdapters,
} from "#harness/registry.ts";

test("t3code is opt-in and MCP-only", () => {
  expect(Adapters.t3code.optIn).toBe(true);
  expect(Adapters.t3code.detect()).toBe(false);
  expect(hasSkills(Adapters.t3code)).toBe(false);
  expect(detectHarnesses()).not.toContain("t3code");
  expect(AllSkillAdapters.map((adapter) => adapter.id)).not.toContain("t3code");

  const mcpTargets = selectAdapters({
    entry: undefined,
    flag: undefined,
    manifest: ["codex", "t3code"],
  });

  const skillTargets = selectSkillAdapters({
    entry: undefined,
    flag: undefined,
    manifest: ["codex", "t3code"],
  });

  expect(mcpTargets.map((adapter) => adapter.id)).toEqual(["codex", "t3code"]);
  expect(skillTargets.map((adapter) => adapter.id)).toEqual(["codex"]);
});

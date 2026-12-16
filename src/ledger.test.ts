import { expect, test } from "bun:test";

import { describeChangeLine, displaySource } from "#ledger.ts";

test("displayed sources redact URL credentials, query values and fragments", () => {
  const source = displaySource("https://user:secret@example.test/repo?token=private#sensitive");

  expect(source).toStartWith("https://example.test/repo");
  expect(source).not.toContain("user");
  expect(source).not.toContain("secret");
  expect(source).not.toContain("private");
  expect(source).not.toContain("sensitive");
});

test("a supplied name cannot inject terminal commands or extra change lines", () => {
  const line = describeChangeLine({
    kind: "skill",
    action: "add",
    name: "alpha\u001B[2J\r\nfake result",
  });

  expect(line).toContain("alpha");
  expect(line).toContain("fake result");
  expect(line).not.toContain("\u001B");
  expect(line).not.toContain("\r");
  expect(line).not.toContain("\n");
});

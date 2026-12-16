import { expect, test } from "bun:test";

import { createTestApp } from "tui";

import { createChecklist } from "#interactive/checklist.ts";
import type { ChecklistOptions } from "#interactive/checklist.ts";

const Entries = [
  { name: "alpha", status: undefined, description: "Formats release notes" },
  { name: "beta", status: "Modified", description: "Reviews pull requests" },
  { name: "gamma", status: undefined, description: "Writes tests" },
];

test("Space checks entries across filters, and Enter returns them in list order", () => {
  const { app, results } = open({ verb: "update", confirm: false });

  app.press("down");
  app.press("down");
  app.press("space");
  expect(app.screen()).toContain("agentsrc · Update Skills · 1 checked");
  app.type("notes");
  expect(app.screen()).toContain("› [ ] alpha");
  app.press("tab");
  app.press("escape");
  expect(app.screen()).toContain("  [x] gamma");
  app.press("enter");
  expect(results).toEqual([["alpha", "gamma"]]);
});

test("Enter with nothing checked acts on the focused entry", () => {
  const { app, results } = open({ verb: "update", confirm: false });

  app.press("down");
  app.input("\n");
  expect(results).toEqual([["beta"]]);
});

test("a removal waits for y, and n goes back to the list", () => {
  const { app, results } = open({ verb: "remove", confirm: true });

  app.press("enter");
  expect(app.screen()).toContain("Remove alpha? y yes · n no");
  app.press("n");
  expect(app.screen()).toContain("type to filter · space check · enter remove · esc cancel");
  expect(results).toEqual([]);
  app.press("enter");
  app.press("ctrl+y");
  app.press("alt+y");
  app.press("down");
  expect(results).toEqual([]);
  expect(app.screen()).toContain("Remove alpha? y yes · n no");
  app.press("y");
  expect(results).toEqual([["alpha"]]);
});

test("Escape clears the filter, then cancels with nothing chosen", () => {
  const { app, results } = open({ verb: "update", confirm: false });

  app.type("zz");
  expect(app.screen()).toContain("Nothing matches.");
  app.press("enter");
  expect(results).toEqual([]);
  app.press("escape");
  expect(app.screen()).toContain("› [ ] alpha");
  app.press("escape");
  expect(results).toEqual([[]]);
});

test("a narrow screen keeps every row within its width", () => {
  const { app, results } = open({ verb: "remove", confirm: true }, 18);

  expect(app.screen().every((line) => line.length <= 18)).toBe(true);
  expect(app.screen().some((line) => line.includes("[ ]") && line.includes("Modified"))).toBe(true);
  app.press("down");
  app.press("space");
  expect(app.screen().some((line) => line.includes("[x]") && line.includes("Modified"))).toBe(true);
  app.press("enter");
  app.press("y");
  expect(results).toEqual([["beta"]]);
});

function open(options: Pick<ChecklistOptions, "verb" | "confirm">, columns = 80) {
  const results: Array<Array<string>> = [];

  const checklist = createChecklist(
    { title: "Update Skills", entries: Entries, ...options },
    (names) => {
      results.push(names);
    }
  );

  return { app: createTestApp({ ...checklist, columns, rows: 24 }), results };
}

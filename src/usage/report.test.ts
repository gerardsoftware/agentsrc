import { expect, test } from "bun:test";

import type { Snapshot } from "#usage/model.ts";
import {
  createReport,
  creditLabel,
  formatReport,
  hasClaimableReset,
  reportTitle,
} from "#usage/report.ts";

const Now = Date.parse("2026-11-16T12:00:00Z");

const Example: Snapshot = {
  provider: "codex",
  account: { name: "person@example.test", id: "account-a" },
  plan: "plus",
  limited: false,
  windows: [
    {
      label: "Usage weekly",
      usedPercent: 25,
      resetsAt: "2026-11-19T12:00:00Z",
    },
  ],
  resets: {
    available: 1,
    credits: [
      {
        id: "private-credit-id",
        count: 1,
        label: "Full",
        expiresAt: "2026-11-20T12:00:00Z",
        expiry: "dated",
        canClaim: true,
      },
    ],
    note: "Long inventory diagnostics",
  },
};

test("compact display keeps the next credit expiry and omits IDs and diagnostics", () => {
  const report = createReport(Example, Now);
  const output = formatReport(report, Now);
  expect(output).toContain("75% left");
  expect(output).not.toContain("pace");
  expect(output).toContain("Next expires in 4d");
  expect(output).not.toContain("private-credit-id");
  expect(output).not.toContain("Long inventory");
  expect(output.split("\n")).toHaveLength(3);
  expect(report.resets.credits[0]?.id).toBe("private-credit-id");
});

test("provider headings identify the account and fall back to its ID", () => {
  const named = reportTitle(createReport(Example, Now));
  expect(named).toContain("Codex");
  expect(named).toContain("person@example.test");
  expect(named).not.toContain("account-a");
  expect(named).toContain("Plus");
  const fallback = reportTitle(
    createReport({ ...Example, account: { name: null, id: "account-a" } }, Now)
  );
  expect(fallback).toContain("Codex");
  expect(fallback).toContain("account-a");
  expect(fallback).toContain("Plus");
});

test("compact display distinguishes a reached limit from a reset that needs refreshing", () => {
  const snapshot = {
    ...Example,
    limited: true,
    windows: [
      {
        label: "Usage primary",
        usedPercent: 100,
        resetsAt: "2026-11-16T12:30:00Z",
      },
    ],
  };

  expect(formatReport(createReport(snapshot, Now), Now)).not.toContain("Refresh Due");
  expect(reportTitle(createReport(snapshot, Now))).toContain("Limit Reached");
  expect(formatReport(createReport(snapshot, Now + 3_600_000), Now + 3_600_000)).toContain(
    "Refresh Due"
  );
});

test("reports show remaining allowance and reset timing without projections", () => {
  const snapshot: Snapshot = {
    ...Example,
    windows: [
      {
        label: "Usage primary",
        usedPercent: 75,
        resetsAt: "2026-11-16T12:30:00Z",
      },
    ],
  };

  const report = createReport(snapshot, Now);
  const output = formatReport(report, Now);
  expect(output).toContain("25% left");
  expect(output).toContain("in 30m");
  expect(output).not.toContain("pace");
  expect(output).not.toContain("runs out");
  expect(output.split("\n")[0]).toContain("Resets in 30m");
  expect(report.windows[0]).toEqual({
    label: "Usage primary",
    usedPercent: 75,
    remainingPercent: 25,
    resetsAt: "2026-11-16T12:30:00Z",
    status: "available",
  });
});

test("unknown credit expiries are not displayed as non-expiring", () => {
  const report = createReport(
    {
      ...Example,
      resets: {
        ...Example.resets,
        credits: Example.resets.credits.map((credit) => ({
          ...credit,
          expiresAt: null,
          expiry: "unknown",
        })),
      },
    },
    Now
  );

  expect(formatReport(report, Now)).toContain("Expiry unknown");
  expect(formatReport(report, Now)).not.toContain("Never expires");
});

test("unsupported reset claims are omitted from the compact display", () => {
  const report = createReport(
    {
      ...Example,
      displayName: "OpenCode Go",
      resets: { supported: false, available: null, credits: [], note: null },
    },
    Now
  );

  expect(formatReport(report, Now)).not.toContain("Banked Resets");
  expect(report.resets.supported).toBe(false);
  expect(reportTitle(report)).toStartWith("OpenCode Go");
});

for (const available of [0, null]) {
  test(`reset rows are hidden when the available count is ${available}`, () => {
    const report = createReport(
      { ...Example, resets: { available, credits: [], note: null } },
      Now
    );

    expect(formatReport(report, Now)).not.toContain("Banked Resets");
    expect(report.resets.available).toBe(available);
  });
}

test("a narrow terminal moves each reset time to its own line", () => {
  const output = formatReport(createReport(Example, Now), Now, { columns: 40 });

  const [allowance, reset] = output.split("\n");
  expect(allowance).toContain("Weekly");
  expect(allowance).toContain("75% left");
  expect(allowance).not.toContain("Resets");
  expect(reset).toContain("Resets in 3d");
});

test("a window with no known reset shows no reset text, even in a narrow terminal", () => {
  const snapshot: Snapshot = {
    ...Example,
    windows: [{ label: "5h", usedPercent: 0, resetsAt: null }],
  };

  for (const columns of [Number.POSITIVE_INFINITY, 20]) {
    const output = formatReport(createReport(snapshot, Now), Now, { columns });

    const [allowance] = output.split("\n");
    expect(allowance).toContain("5h");
    expect(allowance).toContain("100% left");
    expect(output).not.toMatch(/Resets in|Reset unknown/u);
  }
});

test("raw reset names read as the limits they restore", () => {
  expect(creditLabel({ label: "five_hour" })).toBe("5h reset");
  expect(creditLabel({ label: "seven_day_opus" })).toBe("Weekly Opus reset");
  expect(creditLabel({ label: "five_hour, seven_day" })).toBe("5h + Weekly reset");
  expect(creditLabel({ label: "codex_rate_limits" })).toBe("Full reset");
  expect(creditLabel({ label: "Fable reset (returns Fable weekly usage)" })).toBe(
    "Fable reset (returns Fable weekly usage)"
  );
});

test("a banked count without a claimable credit shows the count but offers no claim", () => {
  const report = createReport(
    { ...Example, resets: { available: 2, credits: [], note: null } },
    Now
  );

  expect(formatReport(report, Now)).toContain("Banked Resets: 2");
  expect(hasClaimableReset(report)).toBe(false);
});

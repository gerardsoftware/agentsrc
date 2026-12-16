import type { InspectColor } from "node:util";

import stringWidth from "string-width";

import { Ui } from "#ui.ts";
import type { Credit, Snapshot } from "#usage/model.ts";

type Report = ReturnType<typeof createReport>;

interface FormatOptions {
  color?: boolean;
  /** The terminal width. A row that would not fit moves its reset time to the next line. */
  columns?: number;
}

/** Space the frame's box adds around each line. */
const BoxPadding = 6;

export function createReport(snapshot: Snapshot, now: number) {
  return {
    ...snapshot,
    resets: {
      ...snapshot.resets,
      credits: snapshot.resets.credits.map((credit) => ({ ...credit })),
    },
    fetchedAt: new Date(now).toISOString(),
    windows: snapshot.windows.map((window) => ({
      ...window,
      remainingPercent: Math.max(0, 100 - window.usedPercent),
      status: windowStatus(window, now),
    })),
  };
}

/** The agent's name, its account and plan, and "Limit Reached" when a limit blocks it. */
export function reportTitle(report: Report, name?: string, color = false) {
  const paint = painter(color);

  const title =
    report.displayName ??
    name ??
    `${report.provider.charAt(0).toUpperCase()}${report.provider.slice(1)}`;

  const account = [
    report.account.name ?? report.account.id,
    report.plan && describePlan(report.plan),
  ]
    .filter(Boolean)
    .join(" · ");

  return [
    paint("cyan", title),
    account ? paint("dim", account) : "",
    report.limited ? paint("red", "Limit Reached") : "",
  ]
    .filter(Boolean)
    .join("  ");
}

/** One row per usage window, then the banked resets. */
export function formatReport(report: Report, now: number, options: FormatOptions = {}) {
  const { color = false, columns = Number.POSITIVE_INFINITY } = options;
  const paint = painter(color);
  const labels = report.windows.map((window) => windowLabel(window.label));
  const width = Math.max(0, ...labels.map((label) => stringWidth(label)));

  const rows = report.windows.map((window, index) => {
    const remaining = Math.max(0, Math.min(100, window.remainingPercent));
    const filled = Math.round((remaining / 100) * 8);
    const tone = allowanceColor(remaining);
    const bar = `${paint(tone, "█".repeat(filled))}${paint("dim", "░".repeat(8 - filled))}`;
    const percentage = paint(["bold", tone], `${String(Math.round(remaining)).padStart(3)}% left`);
    // A window without a known reset shows no reset text.
    const reset = window.resetsAt && paint("dim", `Resets ${countdown(window.resetsAt, now)}`);
    const status = window.status === "awaiting_refresh" && paint("yellow", "Refresh Due");

    return {
      head: `${(labels[index] ?? "").padEnd(width)}  ${bar}  ${percentage}`,
      tail: [reset, status].filter(Boolean).join("  "),
    };
  });

  const isWide = rows.every(
    ({ head, tail }) => stringWidth(`${head}  ${tail}`) + BoxPadding <= columns
  );

  const lines = rows.flatMap(({ head, tail }) => {
    if (tail === "") {
      return [head];
    }

    return isWide ? [`${head}  ${tail}`] : [head, `${" ".repeat(width + 2)}${tail}`];
  });

  if (lines.length === 0) {
    lines.push(paint("dim", "No limits reported"));
  }

  if (report.resets.supported !== false && (report.resets.available ?? 0) > 0) {
    const [count, expiry] = resetSummary(report.resets, now, paint);
    const field = `${count}  ${expiry}`;

    lines.push("", ...(stringWidth(field) + BoxPadding <= columns ? [field] : [count, expiry]));
  }

  return lines.join("\n");
}

/** True when the report lists a banked reset that `usage reset` can claim. */
export function hasClaimableReset(report: Report) {
  return report.resets.credits.some((credit) => credit.canClaim && credit.count > 0);
}

/** A reset's name for people, such as "5h reset" for a raw `five_hour` grant. */
export function creditLabel(credit: Pick<Credit, "label">) {
  const { label } = credit;

  if (label === "codex_rate_limits") {
    return "Full reset";
  }

  if (!/^[a-z0-9_]+(?:, [a-z0-9_]+)*$/u.test(label)) {
    return label;
  }

  const windows = label.split(", ").map((id) => windowLabel(id.replaceAll("_", " ")));

  return `${windows.join(" + ")} reset`;
}

/** A usage window's name for people, such as "Weekly Opus" for `seven day opus`. */
export function windowLabel(label: string) {
  return label
    .replace(/^Usage /u, "")
    .replace(/^five hour/u, "5h")
    .replace(/^seven day/u, "Weekly")
    .replace("5-hour", "5h")
    .replace("weekly", "Weekly")
    .split(" ")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

/** A plan's name for people, such as "Pro" for `pro`. */
export function describePlan(plan: string) {
  return `${plan.charAt(0).toUpperCase()}${plan.slice(1)}`;
}

/** When a reset expires, such as "Expires in 18h" or "Never expires". */
export function describeExpiry(credit: Pick<Credit, "expiresAt" | "expiry">, now: number) {
  if (credit.expiresAt) {
    return `Expires ${countdown(credit.expiresAt, now)}`;
  }

  return credit.expiry === "never" ? "Never expires" : "Expiry unknown";
}

function painter(color: boolean) {
  return (format: InspectColor | Array<InspectColor>, value: string) =>
    Ui.style(format, value, color, process.stderr);
}

function resetSummary(resets: Snapshot["resets"], now: number, paint: ReturnType<typeof painter>) {
  const count = `${paint("dim", "Banked Resets:")} ${resets.available}`;
  const live = resets.credits.filter((credit) => credit.canClaim);
  const [next] = live.flatMap((credit) => (credit.expiresAt ? [credit.expiresAt] : [])).toSorted();

  if (next) {
    const hours = (Date.parse(next) - now) / 3_600_000;
    const timing = countdown(next, now);
    const label = timing.startsWith("in ") ? "Next expires in" : "Next expires";

    return [
      count,
      `${paint("dim", label)} ${paint(expiryColor(hours), timing.replace(/^in /u, ""))}`,
    ] as const;
  }

  const neverExpire = live.length > 0 && live.every((credit) => credit.expiry === "never");

  return [count, paint("dim", neverExpire ? "Never expires" : "Expiry unknown")] as const;
}

function countdown(at: string, now: number) {
  const minutes = Math.ceil((Date.parse(at) - now) / 60_000);

  if (minutes <= 0) {
    return "now";
  }

  if (minutes < 60) {
    return `in ${minutes}m`;
  }

  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;

    return `in ${hours}h${remainder ? ` ${remainder}m` : ""}`;
  }

  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);

  return `in ${days}d${hours ? ` ${hours}h` : ""}`;
}

function windowStatus(window: Snapshot["windows"][number], now: number) {
  if (window.resetsAt && Date.parse(window.resetsAt) <= now) {
    return "awaiting_refresh";
  }

  return window.usedPercent >= 100 ? "limited" : "available";
}

function allowanceColor(remaining: number): "red" | "yellow" | "green" {
  if (remaining <= 20) {
    return "red";
  }

  if (remaining <= 50) {
    return "yellow";
  }

  return "green";
}

function expiryColor(hours: number): "red" | "yellow" | "dim" {
  if (hours < 12) {
    return "red";
  }

  if (hours < 24) {
    return "yellow";
  }

  return "dim";
}

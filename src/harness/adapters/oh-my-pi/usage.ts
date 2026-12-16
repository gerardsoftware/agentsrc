import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { z } from "zod";

import type { Snapshot, UsageSource, Window } from "#usage/model.ts";

const Run = promisify(execFile);

const LimitSchema = z.object({
  id: z.string(),
  label: z.string(),
  scope: z.object({ accountId: z.string().optional() }).optional(),
  window: z.object({ resetsAt: z.number().optional() }).optional(),
  amount: z.object({
    used: z.number().optional(),
    limit: z.number().optional(),
    usedFraction: z.number().optional(),
    remainingFraction: z.number().optional(),
    unit: z.string(),
  }),
  status: z.string().optional(),
});

const OutputSchema = z.object({
  reports: z.array(
    z.object({
      provider: z.string(),
      limits: z.array(LimitSchema),
      metadata: z.object({ subscriptionPlan: z.string().optional() }).optional(),
    })
  ),
});

/**
 * Reads quota through `omp usage --json`. oh-my-pi reports every provider account it is signed in
 * to, so one snapshot holds all their limits. The CLI holds the logins; agentsrc sees no token.
 */
export function createOhMyPiUsage(
  readOutput: () => Promise<string | null> = runUsage
): UsageSource {
  return {
    provider: "oh-my-pi",
    aliases: ["omp"],
    async connect() {
      const text = await readOutput();

      if (text === null) {
        return null;
      }

      // One run of `omp` returns every limit, so the snapshot is read here.
      const snapshot = parseUsage(text);

      return { read: () => Promise.resolve(snapshot) };
    },
  };
}

/** The output of `omp usage --json`, or nothing when `omp` is not installed. */
async function runUsage() {
  try {
    const result = await Run("omp", ["usage", "--json"], {
      timeout: 60_000,
      maxBuffer: 10_000_000,
    });

    return result.stdout;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }

    throw new Error("`omp usage --json` failed. Check the accounts in `omp usage accounts`.", {
      cause: error,
    });
  }
}

export function parseUsage(text: string): Snapshot {
  const parsed = parseOutput(text);

  if (parsed === null) {
    throw new Error("Cannot read `omp usage --json`. Update oh-my-pi.");
  }

  const limits = parsed.reports.flatMap((report) => report.limits);

  const windows = limits.flatMap((limit): Array<Window> => {
    const usedPercent = getUsedPercent(limit.amount);

    if (usedPercent === null) {
      return [];
    }

    const resetsAt = limit.window?.resetsAt;

    return [
      {
        id: [limit.scope?.accountId, limit.id].filter(Boolean).join(":"),
        label: limit.label,
        usedPercent,
        resetsAt: resetsAt ? new Date(resetsAt).toISOString() : null,
      },
    ];
  });

  const plans = new Set(parsed.reports.map((report) => report.metadata?.subscriptionPlan));
  const [plan] = plans;

  return {
    provider: "oh-my-pi",
    displayName: "oh-my-pi",
    account: { name: null, id: null },
    plan: plans.size === 1 ? (plan ?? null) : null,
    limited:
      limits.some((limit) => limit.status === "exhausted") ||
      windows.some((window) => window.usedPercent >= 100),
    windows,
    resets: {
      available: null,
      credits: [],
      supported: false,
      note: "Claim resets with `omp usage reset`.",
    },
  };
}

function parseOutput(text: string) {
  try {
    const result = OutputSchema.safeParse(JSON.parse(text));

    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The used share as a percentage, or nothing when the limit has no share, such as a balance. */
function getUsedPercent(amount: z.infer<typeof LimitSchema>["amount"]) {
  const fraction =
    amount.usedFraction ??
    (amount.remainingFraction === undefined ? undefined : 1 - amount.remainingFraction);

  if (fraction !== undefined) {
    return Math.round(fraction * 1000) / 10;
  }

  if (amount.unit === "percent" && amount.used !== undefined) {
    return amount.used;
  }

  if (amount.used !== undefined && amount.limit) {
    return Math.round((amount.used / amount.limit) * 1000) / 10;
  }

  return null;
}

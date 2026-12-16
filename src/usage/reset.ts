import { randomUUID } from "node:crypto";

import { UsageError } from "#errors.ts";
import { Ui } from "#ui.ts";
import type { Credit, Snapshot, UsageAccount } from "#usage/model.ts";
import { creditLabel, describeExpiry, describePlan, windowLabel } from "#usage/report.ts";

/** The agent whose reset is claimed. */
interface ResetAgent {
  /** The harness ID that `arc usage reset` accepts, such as `claude-code`. */
  id: string;
  name: string;
  provider: string;
}

export interface ResetOptions {
  next: boolean;
  yes: boolean;
  credit?: string;
  requestId?: string;
}

type ResetUi = Pick<
  typeof Ui,
  "isInteractive" | "pick" | "confirmReset" | "step" | "hint" | "warn" | "style"
>;

const SoonMs = 12 * 3_600_000;

export function availableResets(credits: Array<Credit>, now: number) {
  return credits
    .filter(
      (credit) =>
        credit.canClaim &&
        credit.count > 0 &&
        (!credit.expiresAt || Date.parse(credit.expiresAt) > now)
    )
    .toSorted((left, right) => expiry(left) - expiry(right));
}

export function resetWarnings(snapshot: Snapshot, credit: Credit, now: number) {
  const warnings: Array<string> = [];

  const covered = snapshot.windows.filter(
    (window) => window.id && credit.restores?.includes(window.id)
  );

  if (credit.expiry === "unknown") {
    warnings.push("This reset’s expiry is unknown.");
  }

  if (covered.length === 0) {
    warnings.push("arc can’t tell which limits this reset restores.");

    return warnings;
  }

  const blocked = snapshot.windows.filter(
    (window) => window.usedPercent >= 100 && !covered.includes(window)
  );

  if (blocked.length > 0) {
    warnings.push(
      `Other limits that ran out may still block usage: ${blocked.map((window) => windowLabel(window.label)).join(", ")}.`
    );
  }

  const expiresSoon = credit.expiresAt !== null && Date.parse(credit.expiresAt) - now < SoonMs;

  if (covered.every((window) => window.usedPercent < 100) && !expiresSoon) {
    warnings.push("This reset restores limits that still have allowance left.");
  }

  return warnings;
}

export async function resetUsage(
  agent: ResetAgent,
  account: UsageAccount,
  options: ResetOptions,
  ui: ResetUi = Ui,
  now = Date.now
) {
  const { claimReset } = account;

  if (!claimReset) {
    throw new UsageError(`${agent.name} doesn’t support claiming banked resets.`);
  }

  requireConfirmation(options, ui.isInteractive());
  const requestId = options.requestId ?? randomUUID();

  // A replay uses the original pair even if a successful first attempt removed the credit.
  if (options.requestId && options.credit) {
    return await retryClaim(agent, claimReset, options.credit, requestId, options.yes, ui);
  }

  const snapshot = await account.read();
  const identity = snapshot.account.name ?? snapshot.account.id;
  const dim = (value: string) => ui.style("dim", value, true, process.stderr);

  if (identity) {
    ui.step(`Account: ${identity}${snapshot.plan ? dim(` · ${describePlan(snapshot.plan)}`) : ""}`);
  }

  const credits = getClaimableCredits(snapshot, agent, now());

  const credit = await chooseCredit(credits, options, ui, now());

  if (!credit) {
    return null;
  }

  const label = creditLabel(credit);

  if (options.next || options.credit) {
    ui.step(`Reset: ${label}${dim(` · ${describeExpiry(credit, now())}`)}`);
  }

  for (const warning of resetWarnings(snapshot, credit, now())) {
    ui.warn(warning);
  }

  if (
    !options.yes &&
    !(await ui.confirmReset(`Claim ${label} for ${identity ?? agent.name}? This spends one reset.`))
  ) {
    return null;
  }

  // Selection and confirmation can outlive a short expiry; do not spend a known-expired credit.
  if (credit.expiresAt && Date.parse(credit.expiresAt) <= now()) {
    throw new Error("The selected reset expired while awaiting confirmation.");
  }

  const claim = await submitClaim(agent, claimReset, credit.id, requestId, ui);

  const restores = snapshot.windows.flatMap((window) =>
    window.id && credit.restores?.includes(window.id) ? [windowLabel(window.label)] : []
  );

  return { claim, credit, identity, restores };
}

function getClaimableCredits(snapshot: Snapshot, agent: ResetAgent, now: number) {
  const credits = availableResets(snapshot.resets.credits, now);

  if (credits.length === 0) {
    throw new Error(snapshot.resets.note ?? `${agent.name} has no banked resets to claim.`);
  }

  return credits;
}

async function retryClaim(
  agent: ResetAgent,
  claimReset: NonNullable<UsageAccount["claimReset"]>,
  creditId: string,
  requestId: string,
  yes: boolean,
  ui: ResetUi
) {
  ui.warn(
    "Retrying an earlier claim. Keep the original signed-in account, credit, and request ID."
  );

  if (!yes && !(await ui.confirmReset(`Retry this ${agent.name} reset claim?`))) {
    return null;
  }

  const claim = await submitClaim(agent, claimReset, creditId, requestId, ui);

  return { claim, credit: null, identity: null, restores: [] };
}

function expiry(credit: Credit) {
  return credit.expiresAt ? Date.parse(credit.expiresAt) : Number.POSITIVE_INFINITY;
}

export class UnconfirmedResetError extends Error {
  override name = "UnconfirmedResetError";
  readonly creditId: string;
  readonly requestId: string;

  constructor(agent: string, creditId: string, requestId: string) {
    super(`${agent} didn’t confirm whether the reset was claimed.`);
    this.creditId = creditId;
    this.requestId = requestId;
  }
}

async function submitClaim(
  agent: ResetAgent,
  claimReset: NonNullable<UsageAccount["claimReset"]>,
  creditId: string,
  requestId: string,
  ui: ResetUi
) {
  ui.step(`Request ID: ${ui.style("dim", requestId, true, process.stderr)}`);

  try {
    const result = await claimReset({ creditId, requestId });

    return { provider: agent.provider, creditId, requestId, ...result };
  } catch {
    const retry = `arc usage reset ${agent.id} --credit ${creditId} --request-id ${requestId}`;

    ui.hint(
      `Retry the same claim, so it can’t spend a second reset:\n${ui.style("blueBright", retry, true, process.stderr)}`
    );

    throw new UnconfirmedResetError(agent.name, creditId, requestId);
  }
}

function requireConfirmation(options: ResetOptions, interactive: boolean) {
  if (!options.yes && !interactive) {
    throw new UsageError("Reset claims require confirmation. Run interactively or pass --yes.");
  }
}

export function validateResetOptions(options: ResetOptions, interactive: boolean) {
  requireConfirmation(options, interactive);

  if (!interactive && !options.next && options.credit === undefined) {
    throw new UsageError("Run interactively to choose a reset, or pass --next --yes.");
  }

  if (options.credit?.trim() === "") {
    throw new UsageError("--credit needs a credit ID.");
  }

  if (options.next && options.credit) {
    throw new UsageError("Choose --next or --credit, not both.");
  }

  if (options.requestId !== undefined && !options.credit) {
    throw new UsageError("A retry needs --credit with the original --request-id.");
  }

  if (options.requestId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/u.test(options.requestId)) {
    throw new UsageError(
      "--request-id must contain 1–64 letters, numbers, underscores, or hyphens."
    );
  }
}

async function chooseCredit(
  credits: Array<Credit>,
  options: ResetOptions,
  ui: ResetUi,
  now: number
) {
  if (options.next) {
    return credits[0] ?? null;
  }

  let chosen = options.credit;

  if (!chosen) {
    if (!ui.isInteractive()) {
      throw new UsageError("Run interactively to choose a reset, or pass --next --yes.");
    }

    chosen =
      (await ui.pick(
        "Which reset do you want to claim?",
        credits.map((credit) => ({
          value: credit.id,
          label: `${creditLabel(credit)} · ${credit.count} available`,
          hint: describeExpiry(credit, now),
        }))
      )) ?? undefined;

    if (!chosen) {
      return null;
    }
  }

  const credit = credits.find((item) => item.id === chosen);

  if (!credit) {
    throw new Error(
      "This reset is unavailable or expired. Run `arc usage` to see the current resets."
    );
  }

  return credit;
}

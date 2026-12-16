import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

import { OperationError } from "#errors.ts";
import type { Scope } from "#scope.ts";

const run = promisify(execFile);

const DefaultStatusTimeoutMs = 20_000;

export type McpAuthState =
  | "authenticated"
  | "needs-auth"
  | "pending-approval"
  | "unsupported"
  | "error"
  | "unknown";

export interface McpAuthStatus {
  state: McpAuthState;
  detail?: string;
  /** Effective endpoint URL reported by the harness CLI, when available. */
  url?: string;
}

export interface McpAuthOptions {
  noBrowser?: boolean;
}

export interface McpAuth {
  /** Whether the harness CLI accepts `--no-browser` during login. */
  supportsNoBrowser?: boolean;
  /** When true, login is scheduled only if `status()` confirms the manifest's endpoint URL. */
  requiresVerifiedUrl?: boolean;
  /** Checks authentication status for configured servers in `scope`. Keyed by server name. */
  status: (scope: Scope, names: Array<string>) => Promise<Record<string, McpAuthStatus>>;
  /** Runs the harness's interactive login command for one server. */
  login: (scope: Scope, name: string, options: McpAuthOptions) => Promise<void>;
}

export type StatusCommandResult = { ok: true; stdout: string } | { ok: false; reason: string };

/** Runs a status command with a timeout and returns stdout or a concise failure reason. */
export async function runStatusCommand(
  command: string,
  args: Array<string>,
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<StatusCommandResult> {
  try {
    const result = await run(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs ?? DefaultStatusTimeoutMs,
    });

    return { ok: true, stdout: result.stdout };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { ok: false, reason: `\`${command}\` is not on PATH` };
    }

    if (error instanceof Error && "killed" in error && error.killed === true) {
      return { ok: false, reason: `\`${command} ${args.join(" ")}\` timed out` };
    }

    const reason = error instanceof Error ? error.message : String(error);

    return { ok: false, reason };
  }
}

/** Runs an interactive harness login command with inherited stdio. */
export async function runInteractiveLogin(
  command: string,
  args: Array<string>,
  options: { cwd: string; env?: NodeJS.ProcessEnv; missingMessage: string }
): Promise<void> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
  });

  try {
    await once(child, "close");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new OperationError(options.missingMessage);
    }

    const reason = error instanceof Error ? error.message : String(error);
    throw new OperationError(`\`${command} ${args.join(" ")}\` failed: ${reason}`);
  }

  if (child.exitCode !== 0) {
    const reason = child.signalCode
      ? `terminated by ${child.signalCode}`
      : `exited with status ${child.exitCode ?? 1}`;

    throw new OperationError(`\`${command} ${args.join(" ")}\` ${reason}.`);
  }
}

/** Maps a single status reason across every requested server name. */
export function unknownStatuses(
  names: Array<string>,
  reason: string
): Record<string, McpAuthStatus> {
  return Object.fromEntries(names.map((name) => [name, { state: "unknown", detail: reason }]));
}

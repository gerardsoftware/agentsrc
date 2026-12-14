import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { testEnvironment } from "#test/support/environment.ts";
import { createTempDir } from "#test/support/temp.ts";

const run = promisify(execFile);
const Entry = path.resolve(import.meta.dirname, "..", "..", "dist", "index.js");
const Executable = process.env.ARC_TEST_EXECUTABLE;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** One isolated machine: a home directory with no harness, and a project directory. */
export interface Sandbox {
  home: string;
  project: string;
  /** Runs the compiled executable when requested, otherwise the Node bundle. */
  agents: (args: string[], env?: Record<string, string>) => Promise<CliResult>;
  /** Runs the CLI as `agents` does, from `cwd` instead of the project directory. */
  agentsIn: (cwd: string, args: string[], env?: Record<string, string>) => Promise<CliResult>;
}

/** The disposable checkout starts without dist. Reuse the first build across test files. */
export async function buildCli() {
  if (await Bun.file(Entry).exists()) {
    return;
  }

  await run("bun", ["run", "build"], { cwd: path.resolve(import.meta.dirname, "..", "..") });
}

/**
 * Creates a sandbox. `detected` names config directories to create in the home, relative to it,
 * such as `.claude`, so that the harness counts as installed.
 */
export async function createSandbox(detected: string[] = []): Promise<Sandbox> {
  const home = await createTempDir();
  const project = path.join(home, "project");
  await mkdir(project, { recursive: true });
  await Promise.all(detected.map((dir) => mkdir(path.join(home, dir), { recursive: true })));

  return {
    agents: (args, env = {}) => runCli(args, { cwd: project, env, home }),
    agentsIn: (cwd, args, env = {}) => runCli(args, { cwd, env, home }),
    home,
    project,
  };
}

/** Resolve the same working directory, environment and executable for pipes and terminals. */
export async function cliInvocation(
  home: string,
  cwd: string,
  args: string[],
  overrides: Record<string, string> = {}
) {
  const directory = await realpath(cwd);
  const relative = path.relative(await realpath(home), directory);

  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("CLI working directory is outside the sandbox.");
  }

  const command: [string, ...string[]] =
    Executable === undefined ? ["node", Entry, ...args] : [path.resolve(Executable), ...args];

  return { command, cwd: directory, env: { ...testEnvironment(process.env, home), ...overrides } };
}

async function runCli(
  args: string[],
  options: { cwd: string; home: string; env: Record<string, string> }
): Promise<CliResult> {
  const { command, cwd, env } = await cliInvocation(options.home, options.cwd, args, options.env);
  const [program, ...parameters] = command;

  try {
    const result = await run(program, parameters, { cwd, env });

    return { code: 0, stderr: result.stderr, stdout: result.stdout };
  } catch (error) {
    if (isExitError(error)) {
      return { code: error.code, stderr: error.stderr, stdout: error.stdout };
    }

    throw error;
  }
}

function isExitError(error: unknown): error is { code: number; stdout: string; stderr: string } {
  return error instanceof Error && "code" in error && Number.isInteger(error.code);
}

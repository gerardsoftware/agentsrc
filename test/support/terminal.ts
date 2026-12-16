import { stripVTControlCharacters } from "node:util";

/** A prompt to wait for, then the keys to type once it shows. */
export type Answer = readonly [prompt: string, keys: string];

export interface TerminalRun {
  command: Array<string>;
  cwd: string;
  env: Record<string, string | undefined>;
  answers: ReadonlyArray<Answer>;
  columns?: number;
}

/**
 * Runs a command in a pseudo-terminal. Each answer is typed once its prompt text appears in the
 * output after the previous answer. Returns the exit code, the output as text, the raw output with
 * its control sequences, and the answers that never got their prompt.
 */
export async function driveTerminal(run: TerminalRun) {
  const decoder = new TextDecoder();
  const pending = [...run.answers];
  let output = "";
  let offset = 0;

  // Enter the fixture explicitly even if a PTY backend ignores the requested cwd.
  const command = [
    "/bin/sh",
    "-c",
    'cd "$1" || exit 1; shift; exec "$@"',
    "arc-test",
    run.cwd,
    ...run.command,
  ];

  const child = Bun.spawn(command, {
    cwd: run.cwd,
    env: { TERM: "xterm", ...run.env },
    terminal: {
      cols: run.columns ?? 100,
      rows: 30,
      data(terminal, bytes) {
        output += decoder.decode(bytes, { stream: true });
        const [next] = pending;

        if (next && stripVTControlCharacters(output.slice(offset)).includes(next[0])) {
          offset = output.length;
          pending.shift();
          terminal.write(next[1]);
        }
      },
    },
    timeout: 20_000,
    killSignal: "SIGKILL",
  });

  const code = await child.exited;
  child.terminal?.close();

  return { code, output: stripVTControlCharacters(output), raw: output, pending };
}

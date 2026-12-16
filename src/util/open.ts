import { spawn } from "node:child_process";
import { once } from "node:events";

import { OperationError } from "#errors.ts";

const SystemOpeners: Partial<Record<NodeJS.Platform, [string, ...Array<string>]>> = {
  darwin: ["open"],
  win32: ["explorer"],
};

/**
 * Opens a file in the user's editor and waits for it to close. `$VISUAL` and `$EDITOR` are run
 * through the shell, as Git does, so they can carry their own arguments. Without either, the
 * system opener shows the file instead.
 */
export async function openInEditor(target: string) {
  const editor = process.env.VISUAL || process.env.EDITOR;

  if (!editor) {
    await openWithSystem(target);

    return;
  }

  const child =
    process.platform === "win32"
      ? spawn(`${editor} "${target}"`, { shell: true, stdio: "inherit" })
      : spawn("sh", ["-c", `${editor} "$@"`, editor, target], { stdio: "inherit" });

  try {
    await once(child, "close");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "it did not start";
    throw new OperationError(`Could not start ${editor}: ${reason}`);
  }

  // A shell that cannot find the editor exits with 127, so this also covers a missing editor.
  if (child.exitCode !== 0) {
    throw new OperationError(
      `${editor} exited with ${child.signalCode ?? `code ${child.exitCode}`}.`
    );
  }
}

/** Opens a file or directory with the system's default app, such as the file manager. */
export async function openWithSystem(target: string) {
  const [command, ...args] = SystemOpeners[process.platform] ?? ["xdg-open"];
  const child = spawn(command, [...args, target], { detached: true, stdio: "ignore" });

  try {
    await once(child, "spawn");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "it did not start";
    throw new OperationError(`Could not open ${target} with ${command}: ${reason}`);
  }

  child.unref();
}

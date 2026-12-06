import { chmod, mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Writes through a temporary file, so a crash never leaves a half-written file.
 *
 * When `file` is a link, the file it points to is replaced and the link stays. Dotfile managers
 * link harness configs such as `~/.codex/config.toml`. Existing permissions are preserved; `mode`
 * applies when creating a new file.
 */
export async function writeFileAtomic(file: string, text: string, options?: { mode?: number }) {
  const target = await resolveLink(file);
  await mkdir(path.dirname(target), { recursive: true });
  const existingMode = await readMode(target);
  const mode = existingMode ?? options?.mode;
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, text, mode === undefined ? undefined : { mode });

  if (mode !== undefined && process.platform !== "win32") {
    await chmod(temporary, mode);
  }

  await rename(temporary, target);
}

async function resolveLink(file: string) {
  try {
    return await realpath(file);
  } catch {
    // The file does not exist yet, so there is no link to follow.
    return file;
  }
}

async function readMode(file: string) {
  try {
    const info = await stat(file);

    return info.mode % 0o1000;
  } catch {
    // The file does not exist yet.
  }
}

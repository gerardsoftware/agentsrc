import { expect, test } from "bun:test";
import { chmod, lstat, readFile, readdir, stat, symlink } from "node:fs/promises";
import path from "node:path";

import { createTempDir, writeFiles } from "#test/support/temp.ts";
import { writeFileAtomic } from "#util/atomic-write.ts";

test("writing creates missing parent directories and leaves no temporary file", async () => {
  const root = await createTempDir();
  const file = path.join(root, "a", "b", "config.toml");

  await writeFileAtomic(file, "x = 1\n");

  expect(await readFile(file, "utf8")).toBe("x = 1\n");
  expect(await readdir(path.dirname(file))).toEqual(["config.toml"]);
});

test("a failed replacement keeps the destination and removes the temporary copy", async () => {
  const root = await createTempDir();
  await writeFiles(root, { "config/original": "untouched" });

  await expect(writeFileAtomic(path.join(root, "config"), "private")).rejects.toMatchObject({
    syscall: "rename",
  });

  expect(await readFile(path.join(root, "config/original"), "utf8")).toBe("untouched");
  expect(await readdir(root)).toEqual(["config"]);
});

test("a temporary file owned by another write is never overwritten or removed", async () => {
  const root = await createTempDir();
  const file = path.join(root, "config");
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFiles(root, { config: "original", [path.basename(temporary)]: "pending" });

  await expect(writeFileAtomic(file, "replacement")).rejects.toMatchObject({ code: "EEXIST" });

  expect(await readFile(temporary, "utf8")).toBe("pending");
  expect(await readFile(file, "utf8")).toBe("original");
});

test("writing through a link replaces the linked file and keeps the link", async () => {
  const root = await createTempDir();
  await writeFiles(root, { "dotfiles/config.toml": "old\n" });
  const link = path.join(root, "config.toml");
  await symlink(path.join(root, "dotfiles", "config.toml"), link);

  await writeFileAtomic(link, "new\n");

  const stats = await lstat(link);
  expect(stats.isSymbolicLink()).toBe(true);
  expect(await readFile(path.join(root, "dotfiles", "config.toml"), "utf8")).toBe("new\n");
});

test.skipIf(process.platform === "win32")(
  "writing preserves existing file mode and applies mode option to new files",
  async () => {
    const root = await createTempDir();
    const created = path.join(root, "settings.json");

    await writeFileAtomic(created, "{}\n", { mode: 0o600 });
    const createdStat = await stat(created);
    expect(createdStat.mode % 0o1000).toBe(0o600);

    await writeFileAtomic(created, '{"a":1}\n');
    const rewrittenStat = await stat(created);
    expect(rewrittenStat.mode % 0o1000).toBe(0o600);

    const custom = path.join(root, "custom.json");
    await writeFiles(root, { "custom.json": "{}\n" });
    await chmod(custom, 0o640);

    await writeFileAtomic(custom, '{"b":2}\n', { mode: 0o600 });
    const customStat = await stat(custom);
    expect(customStat.mode % 0o1000).toBe(0o640);
  }
);

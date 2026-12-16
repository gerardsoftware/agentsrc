import { afterEach, describe, expect, it } from "bun:test";
import path from "node:path";

import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";
import { openInEditor } from "#util/open.ts";

const Saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
const Posix = describe.skipIf(process.platform === "win32");

afterEach(() => {
  setEditor(Saved.EDITOR, Saved.VISUAL);
});

Posix("openInEditor", () => {
  it("uses VISUAL before EDITOR and passes the file as one argument", async () => {
    const root = await createTempDir();
    const target = path.join(root, "meeting notes.md");
    await writeFiles(root, {
      "editor.cjs": `require("node:fs").writeFileSync(__dirname + "/args.json", JSON.stringify(process.argv.slice(2)));`,
    });
    setEditor("false", `node "${path.join(root, "editor.cjs")}" --wait`);

    await openInEditor(target);

    expect(JSON.parse(await readFileText(root, "args.json"))).toEqual(["--wait", target]);
  });

  it("an editor that fails", async () => {
    setEditor("false");

    await expect(openInEditor("notes.md")).rejects.toThrow("false exited with code 1.");
  });

  it("an editor that is not installed", async () => {
    setEditor("arc-test-missing-editor");

    await expect(openInEditor("notes.md")).rejects.toThrow(
      "arc-test-missing-editor exited with code 127."
    );
  });
});

/** Sets the editor variables, removing each one given as undefined. */
function setEditor(editor: string | undefined, visual?: string) {
  delete process.env.EDITOR;
  delete process.env.VISUAL;
  Object.assign(process.env, editor === undefined ? {} : { EDITOR: editor });
  Object.assign(process.env, visual === undefined ? {} : { VISUAL: visual });
}

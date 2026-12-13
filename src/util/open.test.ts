import "#test/support/temp.ts";
import { afterEach, describe, expect, it } from "bun:test";

import { openInEditor } from "#util/open.ts";

const Saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
const Posix = describe.skipIf(process.platform === "win32");

afterEach(() => {
  setEditor(Saved.EDITOR, Saved.VISUAL);
});

Posix("openInEditor", () => {
  it("an editor that succeeds", async () => {
    setEditor("true");

    expect(await openInEditor("notes.md")).toBeUndefined();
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

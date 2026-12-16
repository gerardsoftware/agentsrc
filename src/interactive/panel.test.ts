import { describe, expect, it } from "bun:test";

import { createKeyReader, createTestApp } from "tui";
import type { Key } from "tui";

import {
  editQuery,
  filterEntries,
  handleInterrupt,
  isEnter,
  moveCursor,
} from "#interactive/panel.ts";
import type { ListEntry } from "#interactive/panel.ts";

const Up = "\u001B[A";
const Down = "\u001B[B";
const PageUp = "\u001B[5~";
const PageDown = "\u001B[6~";
const Home = "\u001B[H";
const End = "\u001B[F";
const CtrlC = "\u0003";
const AltA = "\u001Ba";
const Backspace = "\u007F";
const Delete = "\u001B[3~";

describe("filterEntries", () => {
  const alpha: ListEntry = { name: "alpha", status: undefined, description: "Formats notes" };
  const beta: ListEntry = { name: "beta", status: undefined, description: undefined };

  it("an empty filter", () => {
    expect(filterEntries([alpha, beta], "")).toEqual([alpha, beta]);
  });

  it("part of a name", () => {
    expect(filterEntries([alpha, beta], "et")).toEqual([beta]);
  });

  it("a word of a description", () => {
    expect(filterEntries([alpha, beta], "notes")).toEqual([alpha]);
  });

  it("another case", () => {
    expect(filterEntries([alpha, beta], "FORMATS")).toEqual([alpha]);
  });

  it("no match", () => {
    expect(filterEntries([alpha, beta], "zz")).toEqual([]);
  });
});

describe("isEnter", () => {
  it("a carriage return", () => {
    expect(isEnter(readKey("\r"))).toBe(true);
  });

  it("a line feed", () => {
    expect(isEnter(readKey("\n"))).toBe(true);
  });

  it("a letter", () => {
    expect(isEnter(readKey("a"))).toBe(false);
  });
});

describe("editQuery", () => {
  it("a letter", () => {
    expect(editQuery(readKey("c"), "ab")).toBe("abc");
  });

  it("a space", () => {
    expect(editQuery(readKey(" "), "ab")).toBe("ab ");
  });

  it("a paste with control characters", () => {
    expect(editQuery(readKey("\u001B[200~a\u0001b\u007Fc\u001B[201~"), "")).toBe("abc");
  });

  it("a paste of control characters only", () => {
    expect(editQuery(readKey("\u001B[200~\u0001\u001B[201~"), "ab")).toBeUndefined();
  });

  it("Backspace", () => {
    expect(editQuery(readKey(Backspace), "ab")).toBe("a");
  });

  it("Delete", () => {
    expect(editQuery(readKey(Delete), "ab")).toBe("a");
  });

  it("Ctrl+C", () => {
    expect(editQuery(readKey(CtrlC), "ab")).toBeUndefined();
  });

  it("Alt+A", () => {
    expect(editQuery(readKey(AltA), "ab")).toBeUndefined();
  });

  it("an arrow", () => {
    expect(editQuery(readKey(Up), "ab")).toBeUndefined();
  });
});

describe("moveCursor", () => {
  it("up from the middle", () => {
    expect(moveCursor(readKey(Up), 2, 5, 3)).toBe(1);
  });

  it("up from the first row", () => {
    expect(moveCursor(readKey(Up), 0, 5, 3)).toBe(0);
  });

  it("down from the middle", () => {
    expect(moveCursor(readKey(Down), 2, 5, 3)).toBe(3);
  });

  it("down from the last row", () => {
    expect(moveCursor(readKey(Down), 4, 5, 3)).toBe(4);
  });

  it("page up moves one page through the middle of the list", () => {
    expect(moveCursor(readKey(PageUp), 7, 12, 3)).toBe(4);
  });

  it("page up, less than a page from the top", () => {
    expect(moveCursor(readKey(PageUp), 2, 5, 3)).toBe(0);
  });

  it("page down moves one page through the middle of the list", () => {
    expect(moveCursor(readKey(PageDown), 4, 12, 3)).toBe(7);
  });

  it("page down, less than a page from the bottom", () => {
    expect(moveCursor(readKey(PageDown), 2, 5, 3)).toBe(4);
  });

  it("Home", () => {
    expect(moveCursor(readKey(Home), 3, 5, 3)).toBe(0);
  });

  it("End", () => {
    expect(moveCursor(readKey(End), 1, 5, 3)).toBe(4);
  });

  it("End in an empty list", () => {
    expect(moveCursor(readKey(End), 0, 0, 3)).toBe(0);
  });

  it("down in an empty list", () => {
    expect(moveCursor(readKey(Down), 0, 0, 3)).toBe(0);
  });

  it("a letter", () => {
    expect(moveCursor(readKey("a"), 2, 5, 3)).toBeUndefined();
  });
});

describe("handleInterrupt", () => {
  it("Ctrl+C", () => {
    const { app, events } = setupInterrupt();

    app.input(CtrlC);
    expect(events).toEqual(["interrupt"]);
  });

  it("another key", () => {
    const { app, events } = setupInterrupt();

    app.input("a");
    expect(events).toEqual(["key a"]);
  });
});

/** A panel that records each key it gets, wrapped so Ctrl+C records "interrupt" instead. */
function setupInterrupt() {
  const events: Array<string> = [];

  const panel = handleInterrupt(
    {
      view: () => {},
      keys: (key) => {
        events.push(`key ${key.text}`);

        return true;
      },
    },
    () => events.push("interrupt")
  );

  return { app: createTestApp({ ...panel, columns: 20, rows: 5 }), events };
}

/** The one key that a terminal's input makes, as `tui` reads it. */
function readKey(input: string): Key {
  const [key, ...rest] = createKeyReader().read(input);

  if (key === undefined || rest.length > 0) {
    throw new Error(`Expected one key from ${JSON.stringify(input)}.`);
  }

  return key;
}

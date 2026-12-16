import { runApp, text, truncate, wrap } from "tui";
import type { AppOptions, Frame, Key, StyleInput } from "tui";

/** One row of an interactive list: a skill or an MCP server. */
export interface ListEntry {
  name: string;
  /** Set only when something needs attention, such as "Modified". */
  status: string | undefined;
  /** Shown under the list for the focused entry, and matched by the filter. */
  description: string | undefined;
}

/** What a panel draws and how it takes keys: the part of a `tui` app that tests run too. */
export type PanelApp = Pick<AppOptions, "view" | "keys">;

/**
 * Rows of a list screen besides the list, the key hints, and a notice: the header, the filter,
 * the description, and the blank rows between them.
 */
const ChromeRows = 9;
const DescriptionRows = 3;

export const Styles = {
  accent: { fg: 6, bold: true },
  status: { fg: 3 },
  notice: { fg: 3 },
} as const satisfies Record<string, StyleInput>;

/**
 * Runs a panel on the alternate screen until it calls `done`, then gives the terminal back.
 * Ctrl+C ends it with `cancelled`.
 */
export async function runPanel<Outcome>(
  create: (done: (outcome: Outcome) => void) => PanelApp,
  cancelled: Outcome
) {
  const { promise, resolve } = Promise.withResolvers<Outcome>();

  const app = runApp(handleInterrupt(create(resolve), () => resolve(cancelled)));
  const outcome = await promise;
  app.stop();

  return outcome;
}

/**
 * Calls `onInterrupt` for Ctrl+C before the panel sees it. Without this, `tui` exits the process
 * with code 130 and the command can't print its own result.
 */
export function handleInterrupt(app: PanelApp, onInterrupt: () => void): PanelApp {
  return {
    view: app.view,
    keys: (key, frame) => {
      if (key.ctrl && key.base === "c") {
        onInterrupt();

        return true;
      }

      return app.keys?.(key, frame) ?? false;
    },
  };
}

/** The entries whose name or description contains the filter, ignoring case. */
export function filterEntries<Entry extends ListEntry>(entries: Array<Entry>, query: string) {
  const needle = query.toLowerCase();

  return entries.filter((entry) =>
    `${entry.name} ${entry.description ?? ""}`.toLowerCase().includes(needle)
  );
}

/** True for Enter. Before raw mode starts, the terminal turns Enter into a line feed. */
export function isEnter(key: Key) {
  return key.name === "enter" || key.name === "newline";
}

/** The letter typed without modifiers, or "" for any other key. */
export function getLetter(key: Key) {
  return key.name === "char" && !key.ctrl && !key.alt ? key.text : "";
}

/** The filter after a key that edits it, or undefined when the key does not. */
export function editQuery(key: Key, query: string) {
  if (key.name === "backspace" || key.name === "delete") {
    return query.slice(0, -1);
  }

  if ((key.name === "char" || key.name === "paste") && !key.ctrl && !key.alt) {
    const typed = Array.from(key.text)
      .filter((char) => char >= " " && char !== "\u007F")
      .join("");

    return typed === "" ? undefined : `${query}${typed}`;
  }
}

/** The cursor after a key that moves it through `count` rows, or undefined when the key does not. */
export function moveCursor(key: Key, cursor: number, count: number, page: number) {
  const last = Math.max(0, count - 1);

  const targets: Partial<Record<Key["name"], number>> = {
    up: cursor - 1,
    down: cursor + 1,
    pageup: cursor - page,
    pagedown: cursor + page,
    home: 0,
    end: last,
  };

  const target = targets[key.name];

  return target === undefined ? undefined : Math.min(last, Math.max(0, target));
}

/** How many list rows fit under the header, above the description and the key hints. */
export function getListRows(frame: Frame, hints: string, notice: string | undefined) {
  const footer = wrap(hints, frame.rect.columns).length + (notice ? 1 : 0);

  return Math.max(3, frame.rect.rows - ChromeRows - footer);
}

/**
 * Draws a list screen: the header, the filter, the rows around the cursor, the focused entry's
 * description, and the key hints. `mark` puts a prefix before each name, such as a checkbox.
 */
export function drawListScreen<Entry extends ListEntry>(
  frame: Frame,
  screen: {
    title: string;
    query: string;
    entries: Array<Entry>;
    cursor: number;
    hints: string;
    notice?: string;
    mark?: (entry: Entry) => string;
  }
) {
  const height = getListRows(frame, screen.hints, screen.notice);
  let y = drawHeader(frame, screen.title);
  y = drawFilter(frame, y + 1, screen.query, screen.entries.length);
  y = drawList(frame, y + 1, screen, height);
  const focused = screen.entries[screen.cursor];

  // `wrap` gives one empty line for empty text, which would leave a gap.
  const description = focused?.description
    ? wrap(focused.description, frame.rect.columns).slice(0, DescriptionRows)
    : [];

  for (const [index, line] of description.entries()) {
    text(frame, 0, y + 1 + index, line, frame.theme.muted);
  }

  const below = description.length === 0 ? 0 : description.length + 1;
  drawFooter(frame, y + 1 + below, screen.hints, screen.notice);
}

/** `agentsrc · <title>` on the first row. Returns the row after it. */
export function drawHeader(frame: Frame, title: string) {
  return drawLine(frame, 0, [
    { value: "agentsrc", style: Styles.accent },
    { value: ` · ${title}`, style: frame.theme.muted },
  ]);
}

interface Segment {
  value: string;
  style?: StyleInput;
}

/** Draws pieces of one line in their own styles, cut to the screen's width. Returns the next row. */
export function drawLine(frame: Frame, y: number, segments: Array<Segment>) {
  let x = 0;

  for (const segment of segments) {
    const room = frame.rect.columns - x;

    if (room <= 0) {
      break;
    }

    x = text(frame, x, y, truncate(segment.value, room, "…"), segment.style);
  }

  return y + 1;
}

/** The key hints, wrapped to the width, then a notice such as an action that failed. */
export function drawFooter(frame: Frame, y: number, hints: string, notice: string | undefined) {
  const lines = wrap(hints, frame.rect.columns);
  const notices = notice ? wrap(notice, frame.rect.columns) : [];

  for (const [index, line] of lines.entries()) {
    text(frame, 0, y + index, line, frame.theme.muted);
  }

  for (const [index, line] of notices.entries()) {
    text(frame, 0, y + lines.length + index, line, Styles.notice);
  }
}

function drawFilter(frame: Frame, y: number, query: string, count: number) {
  if (query === "") {
    return drawLine(frame, y, [
      { value: "Filter: type a name or a word of its description", style: frame.theme.muted },
    ]);
  }

  return drawLine(frame, y, [
    { value: "Filter: " },
    { value: query, style: Styles.accent },
    { value: ` · ${count} ${count === 1 ? "match" : "matches"}`, style: frame.theme.muted },
  ]);
}

/**
 * The rows around the cursor, each cut to fit with its status at the right, at most `height` of
 * them. Returns the row after the list.
 */
function drawList<Entry extends ListEntry>(
  frame: Frame,
  y: number,
  list: { entries: Array<Entry>; cursor: number; mark?: (entry: Entry) => string },
  height: number
) {
  const { columns } = frame.rect;

  if (list.entries.length === 0) {
    return drawLine(frame, y, [{ value: "Nothing matches.", style: frame.theme.muted }]);
  }

  const start = Math.min(
    Math.max(0, list.cursor - Math.floor(height / 2)),
    Math.max(0, list.entries.length - height)
  );

  const shown = list.entries.slice(start, start + height);

  for (const [offset, entry] of shown.entries()) {
    const isFocused = start + offset === list.cursor;
    const status = entry.status === undefined ? "" : ` ${entry.status}`;
    const room = Math.max(1, columns - status.length);
    const label = `${isFocused ? "› " : "  "}${list.mark?.(entry) ?? ""}${entry.name}`;
    text(frame, 0, y + offset, truncate(label, room, "…"), isFocused ? Styles.accent : undefined);

    if (status !== "" && columns > status.length + 3) {
      text(frame, columns - status.length, y + offset, status, Styles.status);
    }
  }

  return y + shown.length;
}

import type { Key } from "tui";

import {
  drawListScreen,
  editQuery,
  filterEntries,
  getLetter,
  getListRows,
  isEnter,
  moveCursor,
  runPanel,
} from "#interactive/panel.ts";
import type { ListEntry, PanelApp } from "#interactive/panel.ts";

export interface ChecklistOptions {
  /** The screen's title, such as "Update Skills". */
  title: string;
  verb: "update" | "remove";
  entries: Array<ListEntry>;
  /** Asks before acting. `--yes` and `--dry-run` turn it off. */
  confirm: boolean;
}

/**
 * Lets the user check entries in a full-screen, filterable list. Returns the checked names in
 * list order, or none when the user cancels.
 */
export async function chooseEntries(options: ChecklistOptions) {
  return await runPanel<Array<string>>((done) => createChecklist(options, done), []);
}

/**
 * The checklist as a `tui` app. Space checks the focused entry; Enter acts on the checked
 * entries, or on the focused one when none is checked. Escape clears the filter, then cancels.
 */
export function createChecklist(
  options: ChecklistOptions,
  onDone: (names: Array<string>) => void
): PanelApp {
  const state = {
    query: "",
    cursor: 0,
    checked: new Set<string>(),
    isDone: false,
  };

  // The names waiting for "y" or "n", while a removal is being confirmed.
  let confirming: Array<string> | undefined;

  const getVisible = () => filterEntries(options.entries, state.query);
  const verb = `${options.verb.charAt(0).toUpperCase()}${options.verb.slice(1)}`;

  const finish = (names: Array<string>) => {
    if (!state.isDone) {
      state.isDone = true;
      onDone(names);
    }
  };

  const getHints = () =>
    confirming === undefined
      ? `type to filter · space check · enter ${options.verb} · esc cancel`
      : `${verb} ${confirming.join(", ")}? y yes · n no`;

  function submit() {
    const focused = getVisible()[state.cursor];
    const checked = options.entries.filter((entry) => state.checked.has(entry.name));
    const names = checked.length > 0 ? checked.map((entry) => entry.name) : [focused?.name];
    const chosen = names.filter((name) => name !== undefined);

    if (chosen.length === 0) {
      return;
    }

    if (options.confirm) {
      confirming = chosen;
    } else {
      finish(chosen);
    }
  }

  function handleKey(key: Key, page: number) {
    const visible = getVisible();
    const query = editQuery(key, state.query);
    const cursor = moveCursor(key, state.cursor, visible.length, page);
    const focused = visible[state.cursor];

    // A typed space is a `char`; tui's own `press("space")` names it `space`. Both share the base.
    if (key.base === "space" || key.name === "tab") {
      if (focused && !state.checked.delete(focused.name)) {
        state.checked.add(focused.name);
      }
    } else if (query !== undefined) {
      state.query = query;
      state.cursor = 0;
    } else if (cursor !== undefined) {
      state.cursor = cursor;
    } else if (isEnter(key)) {
      submit();
    } else if (key.name === "escape" && state.query === "") {
      finish([]);
    } else if (key.name === "escape") {
      state.query = "";
      state.cursor = 0;
    }
  }

  return {
    keys: (key, frame) => {
      if (confirming === undefined) {
        handleKey(key, getListRows(frame, getHints(), undefined));
      } else if (getLetter(key) === "y") {
        finish(confirming);
      } else if (getLetter(key) === "n" || key.name === "escape") {
        confirming = undefined;
      }

      frame.redraw();

      return true;
    },

    view: (frame) => {
      const count = state.checked.size;

      drawListScreen(frame, {
        title: `${options.title}${count === 0 ? "" : ` · ${count} checked`}`,
        query: state.query,
        entries: getVisible(),
        cursor: state.cursor,
        hints: getHints(),
        mark: (entry) => (state.checked.has(entry.name) ? "[x] " : "[ ] "),
      });
    },
  };
}

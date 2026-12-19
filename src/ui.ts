import { AsyncLocalStorage } from "node:async_hooks";
import { styleText, stripVTControlCharacters } from "node:util";
import type { InspectColor } from "node:util";

import { isCancel, multiselect, select, spinner, text } from "@clack/prompts";
import type { TextOptions } from "@clack/prompts";
import stringWidth from "string-width";

import { PromptCancelledError } from "#errors.ts";
import { describeChangeLine, describeInherited, describeUpToDate, groupChanges } from "#ledger.ts";
import type { Change, ChangeBox } from "#ledger.ts";
import type { ConfigValue } from "#util/config-value.ts";

export interface UiMessage {
  kind: "info" | "warning";
  text: string;
}

/** One row of `skills list` or `mcp list`. */
export interface ListItem {
  name: string;
  /** Where it lives: an install path or a source. */
  location: string;
  /** Set only when something is wrong, such as "Missing". */
  status?: { text: string; tone: "yellow" | "red" | "gray" };
  fields: Array<[label: string, value: string]>;
}

interface Ledger {
  changes: Array<Change>;
  hints: Array<string>;
  inherited: Array<Change>;
  dryRun?: boolean;
  json?: boolean;
  /** A `list --json` run: stderr shows nothing but an error, and nothing asks a question. */
  isQuiet?: boolean;
  verbose?: boolean;
  /** A command that changes things, run in a terminal: its messages are drawn in a frame. */
  isFramed?: boolean;
  /** The frame's opening line is drawn. */
  isOpen?: boolean;
  finished?: boolean;
  warnings: Array<string>;
  inventory: Map<"skill" | "mcp", Set<string>>;
  noChanges?: string;
}

const Changes = new AsyncLocalStorage<Ledger>();
const Output = new AsyncLocalStorage<(message: UiMessage) => void>();

/** All terminal output and prompts. Results go to stdout; everything else goes to stderr. */
export const Ui = {
  async withLedger<Result>(run: () => Promise<Result>) {
    return await Changes.run(
      { changes: [], hints: [], inherited: [], warnings: [], inventory: new Map() },
      run
    );
  },

  describeInventory(kind: "skill" | "mcp", names: Array<string>) {
    const ledger = getLedger();

    if (!ledger) {
      return;
    }

    const inventory = ledger.inventory.get(kind) ?? new Set<string>();

    for (const name of names) {
      inventory.add(name);
    }

    ledger.inventory.set(kind, inventory);
  },

  noChanges(message: string) {
    const ledger = getLedger();

    if (ledger) {
      ledger.noChanges = message;
    }
  },

  trackChanges(dryRun: boolean) {
    const ledger = getLedger();

    if (ledger) {
      ledger.dryRun = dryRun;
    }
  },

  /** Starts a command that changes things. Its terminal output is drawn in a frame. */
  configureLedger(dryRun: boolean, json: boolean, verbose: boolean) {
    const ledger = Changes.getStore();

    if (ledger) {
      ledger.dryRun = json ? dryRun : undefined;
      ledger.json = json;
      ledger.verbose = verbose;
      ledger.isFramed = !json;
    }
  },

  /** Draws the terminal output of a command that changes no files, such as `usage`, in a frame. */
  frame() {
    const ledger = Changes.getStore();

    if (ledger) {
      ledger.isFramed = true;
    }
  },

  /** A titled box in the frame, such as one agent's usage. Without a frame, prints to stdout. */
  box(title: string, lines: Array<string>, isResult = false) {
    const frame = getFrame();

    if (!frame) {
      Ui.print([title, ...lines.map((line) => `  ${line}`)].join("\n"));

      return;
    }

    openFrame(frame);
    drawPanel(isResult ? paint("green", title) : title, lines);
  },

  /** A failed step that does not end the command, such as an agent whose usage is unavailable. */
  failure(message: string) {
    const frame = getFrame();

    if (!frame) {
      Ui.error(message);

      return;
    }

    openFrame(frame);
    drawStep(paint("red", "■"), message);
  },

  /** Keeps stderr quiet for a command that prints JSON but records no changes, such as `list`. */
  quiet() {
    const ledger = Changes.getStore();

    if (ledger) {
      ledger.isQuiet = true;
    }
  },

  isJsonLedger() {
    const ledger = Changes.getStore();

    return (ledger?.json === true || ledger?.isQuiet === true) && !Output.getStore();
  },

  change(change: Change) {
    const ledger = getLedger();

    if (!ledger) {
      Ui.info(describeChangeLine(change));

      return;
    }

    const inherited = ledger.inherited.find(
      (row) => row.kind === change.kind && row.name === change.name
    );

    ledger.changes.push(
      inherited && !change.field
        ? { ...change, detail: inherited.detail, fields: inherited.fields }
        : change
    );
  },

  /** Records accepted changes of an inherited manifest, so the rows that apply them show them. */
  inheritedChanges(changes: Array<Change>) {
    const ledger = getLedger();

    if (ledger) {
      ledger.inherited.push(...changes);
    } else {
      for (const change of changes) {
        Ui.info(describeChangeLine(change));
      }
    }
  },

  /** Shows the changes of an inherited manifest that wait for approval. */
  showInherited(changes: Array<Change>) {
    if (changes.length === 0) {
      return;
    }

    if (Ui.isJsonLedger()) {
      Changes.getStore()?.changes.push(...changes.map((change) => ({ ...change, planned: true })));

      return;
    }

    if (!getFrame()) {
      for (const change of changes) {
        Ui.info(describeChangeLine(change));
      }

      return;
    }

    drawBox(describeInherited(changes));
  },

  /**
   * Ends the command's output. A framed command draws what changed, then "Done!" or the error.
   * Returns true when the error was shown here, or returned as JSON.
   */
  finishChanges(error?: string) {
    const ledger = Changes.getStore();

    if (!ledger || ledger.finished) {
      return;
    }

    ledger.finished = true;

    if (ledger.json) {
      Ui.json({
        dryRun: ledger.dryRun ?? false,
        changes: ledger.changes.map(({ action, ...row }) => ({
          op: action,
          ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)),
        })),
        warnings: ledger.warnings,
        errors: error === undefined ? [] : [error],
      });

      return true;
    }

    if (!ledger.isFramed) {
      if (error === undefined) {
        for (const hint of ledger.hints.splice(0)) {
          Ui.info(hint);
        }
      }

      return;
    }

    openFrame(ledger);
    const options = { dryRun: ledger.dryRun ?? false, verbose: ledger.verbose ?? false };

    for (const box of groupChanges(ledger.changes, options)) {
      drawBox(box);
    }

    if (error !== undefined) {
      closeFrame(paint("red", error), ledger.hints.splice(0));

      return true;
    }

    if (ledger.changes.length === 0 && ledger.dryRun !== undefined) {
      drawStep(
        paint("green", "◆"),
        paint("green", ledger.noChanges ?? describeUpToDate(ledger.inventory))
      );
    }

    for (const hint of ledger.hints.splice(0)) {
      drawStep(paint("blue", "●"), hint);
    }

    closeFrame(
      ledger.dryRun === true
        ? `${paint("yellow", "Dry run")} ${paint("dim", "· No files were changed.")}`
        : paint("green", "Done!")
    );
  },

  /** A next step or a note to read after the run, such as a command to try. */
  hint(message: string) {
    const ledger = getLedger();

    if (ledger && (ledger.isFramed || ledger.dryRun !== undefined)) {
      ledger.hints.push(message);
    } else {
      Ui.info(message);
    }
  },

  /** A completed step of a framed command, such as "Found 2 skills". */
  step(message: string) {
    const frame = getFrame();

    if (frame) {
      openFrame(frame);
      drawStep(paint("green", "◇"), message);
    }
  },

  /** Text that reads as code: a command, a flag, or a path. */
  code(value: string, stream: NodeJS.WriteStream = process.stderr) {
    return Ui.style("blueBright", value, true, stream);
  },

  error(message: string) {
    const hints = Changes.getStore()?.hints.splice(0) ?? [];
    const lines = [`${paint("red", "✗")} ${message}`, ...hints.map((hint) => `  ${hint}`)];

    // A quiet run still shows its error, so it is written here and not through `info`.
    if (Output.getStore()) {
      for (const line of lines) {
        Ui.info(line);
      }
    } else {
      process.stderr.write(`${lines.join("\n")}\n`);
    }
  },

  /** Prints a titled list to stdout: each item's name and location, then its labelled fields. */
  list(title: string, items: Array<ListItem>) {
    const out = process.stdout;
    const columns = out.isTTY ? out.columns : Number.POSITIVE_INFINITY;

    const color = (format: InspectColor | Array<InspectColor>, value: string) =>
      Ui.style(format, value, true, out);

    const nameWidth = Math.max(...items.map((item) => stringWidth(item.name)));

    Ui.print(color("bold", title));
    Ui.print("");

    for (const item of items) {
      const status = item.status ? `  ${color(item.status.tone, item.status.text)}` : "";
      const padding = " ".repeat(nameWidth - stringWidth(item.name));
      const first = `${color("cyan", item.name)}${padding}  ${color("dim", item.location)}${status}`;

      if (measure(first) <= columns) {
        Ui.print(first);
      } else {
        Ui.print(`${color("cyan", item.name)}${status}`);
        Ui.print(`  ${color("dim", item.location)}`);
      }

      const units = item.fields.map(([label, value]) => `${color("dim", `${label}:`)} ${value}`);

      for (const line of wrapUnits(units, columns, "  ")) {
        Ui.print(line);
      }
    }
  },

  /** Routes operation messages to `output` instead of the terminal, such as for a silent preflight. */
  capture<Result>(output: (message: UiMessage) => void, run: () => Promise<Result>) {
    return Output.run(output, run);
  },
  /** Asks a yes or no question. Call it only when `isInteractive` is true. */
  async confirm(message: string) {
    return await Ui.confirmReset(message);
  },

  async pick(
    message: string,
    options: Array<{ value: string; label: string; hint?: string }>,
    signal?: AbortSignal
  ) {
    const value = await inFrame(
      async () => await select({ message, options, output: process.stderr, signal })
    );

    return isCancel(value) ? null : value;
  },

  async text(options: Pick<TextOptions, "message" | "placeholder" | "signal" | "validate">) {
    const value = await inFrame(async () => await text({ ...options, output: process.stderr }));

    return isCancel(value) ? null : value;
  },

  async confirmReset(message: string) {
    const { confirm } = await import("@clack/prompts");

    const value = await inFrame(
      async () => await confirm({ message, initialValue: false, output: process.stderr })
    );

    return !isCancel(value) && value;
  },

  style(
    format: InspectColor | Array<InspectColor>,
    value: string,
    enabled = true,
    stream: NodeJS.WriteStream = process.stdout
  ) {
    const forced = process.env.FORCE_COLOR;

    const supported =
      forced === undefined ? Boolean(stream.isTTY) && process.env.TERM !== "dumb" : forced !== "0";

    if (!enabled || process.env.NO_COLOR !== undefined || !supported) {
      return value;
    }

    return styleText(format, value, { validateStream: false });
  },

  spinner() {
    const frame = getFrame();

    if (frame) {
      openFrame(frame);
    }

    return spinner({ output: process.stderr, withGuide: false });
  },

  info(message: string) {
    const output = Output.getStore();

    if (output) {
      output({ kind: "info", text: message });

      return;
    }

    if (Ui.isJsonLedger()) {
      return;
    }

    const frame = getFrame();

    if (frame) {
      openFrame(frame);
      write(message.split("\n").map((line) => `${paint("gray", "│")}  ${line}`));
      write([paint("gray", "│")]);

      return;
    }

    process.stderr.write(`${message}\n`);
  },

  /** True when a person can answer a prompt. */
  isInteractive() {
    return (
      Boolean(process.stdin.isTTY && process.stderr.isTTY) && !process.env.CI && !Ui.isJsonLedger()
    );
  },

  json(value: ConfigValue) {
    process.stdout.write(`${JSON.stringify(value, undefined, 2)}\n`);
  },

  /** Prints a result line, such as one row of `list`. */
  print(message: string) {
    process.stdout.write(`${message}\n`);
  },

  /** Asks the user to pick from a list. Call it only when `isInteractive` is true. */
  async select(message: string, choices: Array<string>, required = true) {
    const result = await inFrame(
      async () =>
        await multiselect({
          message,
          options: choices.map((choice) => ({ value: choice, label: choice })),
          output: process.stderr,
          required,
        })
    );

    if (isCancel(result)) {
      throw new PromptCancelledError("Prompt was cancelled.");
    }

    return result;
  },

  warn(message: string) {
    const output = Output.getStore();

    if (output) {
      output({ kind: "warning", text: message });

      return;
    }

    if (Ui.isJsonLedger()) {
      Changes.getStore()?.warnings.push(message);

      return;
    }

    const frame = getFrame();

    if (frame) {
      openFrame(frame);
      drawStep(paint("yellow", "▲"), paint("yellow", message));

      return;
    }

    process.stderr.write(`${paint("yellow", "▲")} ${message}\n`);
  },
};

/** The ledger of a command run from the terminal. Captured output keeps none. */
function getLedger() {
  return Output.getStore() ? undefined : Changes.getStore();
}

/** The ledger of a framed command, while its frame is still open. */
function getFrame() {
  const ledger = getLedger();

  return ledger?.isFramed && !ledger.finished ? ledger : undefined;
}

function paint(format: InspectColor | Array<InspectColor>, value: string) {
  return Ui.style(format, value, true, process.stderr);
}

function write(lines: Array<string>) {
  process.stderr.write(`${lines.join("\n")}\n`);
}

function measure(value: string) {
  return stringWidth(stripVTControlCharacters(value));
}

function openFrame(ledger: Ledger) {
  if (ledger.isOpen) {
    return;
  }

  ledger.isOpen = true;
  write([`${paint("gray", "┌")}  ${paint(["bgCyan", "black"], " agentsrc ")}`, paint("gray", "│")]);
}

/**
 * Runs a prompt inside an open frame. A Clack prompt starts with its own bar, so it is drawn over
 * the frame's last bar, and the frame's bar follows the answer.
 */
async function inFrame<Result>(prompt: () => Promise<Result>) {
  const frame = getFrame();

  if (!frame) {
    return await prompt();
  }

  openFrame(frame);
  process.stderr.write("\u001B[1A");
  const result = await prompt();
  write([paint("gray", "│")]);

  return result;
}

/** A line with a symbol, such as `◇  Found 2 skills`, then the frame's bar. */
function drawStep(symbol: string, message: string) {
  const [first = "", ...rest] = message.split("\n");
  const bar = paint("gray", "│");
  write([`${symbol}  ${first}`, ...rest.map((line) => `${bar}  ${line}`), bar]);
}

/** Ends the frame with `└  message`. Lines after it, such as next steps, are indented under it. */
function closeFrame(message: string, after: Array<string> = []) {
  const [first = "", ...rest] = message.split("\n");
  const lines = [...rest, ...after].flatMap((line) => line.split("\n"));

  write([`${paint("gray", "└")}  ${first}`, ...lines.map((line) => `   ${line}`)]);
}

/** Draws a box of changes. A box wider than the terminal loses its right border instead of breaking. */
function drawBox(box: ChangeBox) {
  const lines = box.rows.flatMap((row, index) => {
    const headline = box.isResult
      ? `${paint("green", "✓")} ${row.headline}`
      : paint("cyan", row.headline);

    const tag = row.tag === undefined ? "" : `  ${paint("dim", row.tag)}`;
    const fields = row.fields.map(([label, value]) => `  ${paint("dim", `${label}:`)} ${value}`);
    const gap = !box.isResult && index < box.rows.length - 1 ? [""] : [];

    return [`${headline}${tag}`, ...fields, ...gap];
  });

  drawPanel(box.isResult ? paint("green", box.title) : box.title, lines);
}

/** Draws a titled box. A box wider than the terminal loses its right border instead of breaking. */
function drawPanel(title: string, lines: Array<string>) {
  const bar = paint("gray", "│");
  const width = Math.max(measure(title) + 1, ...lines.map((line) => measure(line)));
  const total = width + 6;
  const columns = process.stderr.isTTY ? process.stderr.columns : Number.POSITIVE_INFINITY;

  if (total > columns) {
    write([`${paint("green", "◇")}  ${title}`, ...lines.map((line) => `${bar}  ${line}`), bar]);

    return;
  }

  const rule = "─".repeat(total - measure(title) - 5);
  const blank = `${bar}${" ".repeat(total - 2)}${bar}`;

  write([
    `${paint("green", "◇")}  ${title} ${paint("gray", `${rule}╮`)}`,
    blank,
    ...lines.map((line) => `${bar}  ${line}${" ".repeat(width - measure(line))}  ${bar}`),
    blank,
    paint("gray", `├${"─".repeat(total - 2)}╯`),
    bar,
  ]);
}

/** Joins `Label: value` units with two spaces, starting a new line before one that would not fit. */
function wrapUnits(units: Array<string>, columns: number, indent: string) {
  const lines: Array<string> = [];
  let line = "";

  for (const unit of units) {
    const next = line === "" ? `${indent}${unit}` : `${line}  ${unit}`;

    if (line !== "" && measure(next) > columns) {
      lines.push(line);
      line = `${indent}${unit}`;
    } else {
      line = next;
    }
  }

  return line === "" ? lines : [...lines, line];
}

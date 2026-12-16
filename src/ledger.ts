import { homedir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { describeHarnesses } from "#harness/ids.ts";

/** One thing a command changed, or would change in a dry run. */
export interface Change {
  kind: "skill" | "mcp" | "lock" | "manifest";
  action: "add" | "update" | "reinstall" | "restore" | "remove" | "change";
  name: string;
  /** The source, such as `owner/repo` or a URL. `--json` keeps it; the terminal shows it in `--verbose`. */
  detail?: string;
  harnesses?: Array<string>;
  targets?: Array<string>;
  /** A value that changed, such as a package version. */
  field?: string;
  from?: string;
  to?: string;
  /** Other labelled values, such as the fields an inherited manifest changed. */
  fields?: Array<[label: string, value: string]>;
  planned?: boolean;
}

/** A titled group of changes, drawn as one box. */
export interface ChangeBox {
  title: string;
  /** True once the changes are applied. False for a dry run or a change that waits for approval. */
  isResult: boolean;
  rows: Array<{ headline: string; tag?: string; fields: Array<[label: string, value: string]> }>;
}

type Kind = Change["kind"];

type Action = Change["action"];

const KindOrder: Array<Kind> = ["manifest", "lock", "skill", "mcp"];
const ActionOrder: Array<Action> = ["add", "update", "reinstall", "restore", "change", "remove"];

const Nouns = {
  manifest: ["manifest", "manifests"],
  lock: ["lockfile", "lockfiles"],
  mcp: ["MCP server", "MCP servers"],
  skill: ["skill", "skills"],
} as const satisfies Record<Kind, readonly [string, string]>;

const Verbs = {
  add: ["add", "Added"],
  change: ["relink", "Relinked"],
  reinstall: ["reinstall", "Reinstalled"],
  remove: ["remove", "Removed"],
  restore: ["restore", "Restored"],
  update: ["update", "Updated"],
} as const satisfies Record<Action, readonly [string, string]>;

/** The verb for each action, as the result title and the dry run title say it. */
function getVerb(kind: Kind, action: Action) {
  if (action === "add" && kind === "skill") {
    return ["install", "Installed"] as const;
  }

  if (action === "add" && kind === "lock") {
    return ["create", "Created"] as const;
  }

  return Verbs[action];
}

const FieldLabels = new Map([
  ["args", "Arguments"],
  ["env", "Environment"],
  ["ref", "Commit"],
  ["url", "URL"],
]);

/** The label people read for a manifest or lock field, such as `URL` for `url`. */
export function labelField(key: string) {
  return FieldLabels.get(key) ?? `${key.charAt(0).toUpperCase()}${key.slice(1)}`;
}

/** A title with every word capitalized, such as "Would Remove 1 MCP Server". */
export function toTitleCase(text: string) {
  return text.replaceAll(/(?<=^|\s)\p{Ll}/gu, (letter) => letter.toUpperCase());
}

export function countOf(kind: Kind, count: number) {
  const [one, many] = Nouns[kind];

  return `${count} ${count === 1 ? one : many}`;
}

/** Groups changes into one box per kind and action, such as "Installed 2 Skills". */
export function groupChanges(
  changes: Array<Change>,
  options: { dryRun: boolean; verbose: boolean }
) {
  return KindOrder.flatMap((kind) =>
    ActionOrder.flatMap((action): Array<ChangeBox> => {
      const group = changes.filter((change) => change.kind === kind && change.action === action);

      if (group.length === 0) {
        return [];
      }

      const [verb, past] = getVerb(kind, action);
      const count = countOf(kind, group.length);
      // A frozen run plans changes it refuses to make, so they read as a plan, not a result.
      const isPlan = options.dryRun || group.every((change) => change.planned);

      return [
        {
          isResult: !isPlan,
          rows: group.map((change) => ({
            fields: describeFields(change, options.verbose),
            headline: getHeadline(change),
          })),
          title: toTitleCase(isPlan ? `Would ${verb} ${count}` : `${past} ${count}`),
        },
      ];
    })
  );
}

/** The box of changes that an inherited manifest made, shown before they are accepted. */
export function describeInherited(changes: Array<Change>): ChangeBox {
  const tags = { add: "Added", remove: "Removed" } as const;

  return {
    isResult: false,
    rows: changes.map((change) => ({
      fields: change.fields ?? [],
      headline: singleLine(change.name),
      tag: change.action === "add" || change.action === "remove" ? tags[change.action] : "Changed",
    })),
    title: "Inherited Changes",
  };
}

/** One line per change, for output that draws no boxes. */
export function describeChangeLine(change: Change) {
  const [, past] = getVerb(change.kind, change.action);
  const agents = change.harnesses?.length ? ` (${describeHarnesses(change.harnesses)})` : "";

  return `${past} ${singleLine(change.name)}${agents}`;
}

/** What a run with nothing to do says, such as "16 skills are up to date". */
export function describeUpToDate(inventory: Map<"skill" | "mcp", Set<string>>) {
  const counts = (["skill", "mcp"] as const).flatMap((kind) => {
    const size = inventory.get(kind)?.size ?? 0;

    return size === 0 ? [] : [{ kind, size }];
  });

  if (counts.length === 0) {
    return "Everything is up to date";
  }

  const isOne = counts.length === 1 && counts[0]?.size === 1;
  const items = counts.map(({ kind, size }) => countOf(kind, size)).join(" and ");

  return `${items} ${isOne ? "is" : "are"} up to date`;
}

function getHeadline(change: Change) {
  const canonical = change.kind === "skill" ? change.targets?.[0] : undefined;

  return singleLine(canonical === undefined ? change.name : displayPath(canonical));
}

function describeFields(change: Change, verbose: boolean) {
  const fields: Array<[string, string]> = [];

  if (change.harnesses?.length) {
    fields.push(["Agents", describeHarnesses(change.harnesses)]);
  }

  if (change.field !== undefined && change.from !== undefined && change.to !== undefined) {
    fields.push([labelField(change.field), `${change.from} → ${change.to}`]);
  }

  fields.push(...(change.fields ?? []));

  if (verbose && change.detail !== undefined) {
    fields.push(["Source", change.detail]);
  }

  if (verbose && change.targets?.length) {
    fields.push(["Paths", change.targets.map((target) => displayPath(target)).join(", ")]);
  }

  return fields.map(([label, value]): [string, string] => [label, singleLine(value)]);
}

export function displayPath(value: string) {
  if (!path.isAbsolute(value)) {
    return value;
  }

  const relative = path.relative(process.cwd(), value);

  if (relative === "") {
    return ".";
  }

  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
    return relative;
  }

  const home = path.relative(homedir(), value);

  return home !== ".." && !home.startsWith(`..${path.sep}`) && !path.isAbsolute(home)
    ? `~/${home}`
    : value;
}

export function displaySource(value: string) {
  const url = URL.parse(value);

  if (url && (url.protocol === "http:" || url.protocol === "https:")) {
    url.username = "";
    url.password = "";

    if (url.search) {
      url.search = "?[redacted]";
    }

    url.hash = "";

    return url.href;
  }

  return displayPath(value);
}

/** Removes terminal control sequences and line breaks from text a manifest or source supplied. */
export function singleLine(value: string) {
  return stripVTControlCharacters(value).replaceAll(/[\r\n]/gu, " ");
}

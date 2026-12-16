/** Harness ids, as skills.sh spells them. */
export const HarnessIds = [
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "pi",
  "oh-my-pi",
  "t3code",
] as const;

export type HarnessId = (typeof HarnessIds)[number];

/** Product names, for messages people read. */
export const HarnessNames = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  "oh-my-pi": "oh-my-pi",
  t3code: "T3 Code",
} as const satisfies Record<HarnessId, string>;

/** Joins harness ids as product names in a stable order, such as "Claude Code, Codex". */
export function describeHarnesses(ids: ReadonlyArray<string>) {
  return HarnessIds.flatMap((id) => (ids.includes(id) ? [HarnessNames[id]] : [])).join(", ");
}

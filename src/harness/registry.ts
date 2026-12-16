import { Antigravity } from "#harness/adapters/antigravity/index.ts";
import { ClaudeCode } from "#harness/adapters/claude-code/index.ts";
import { Codex } from "#harness/adapters/codex/index.ts";
import { OhMyPi } from "#harness/adapters/oh-my-pi/index.ts";
import { OpenCode } from "#harness/adapters/opencode/index.ts";
import { Pi } from "#harness/adapters/pi/index.ts";
import { T3Code } from "#harness/adapters/t3code/index.ts";
import { HarnessIds } from "#harness/ids.ts";
import type { HarnessId } from "#harness/ids.ts";
import type { McpAuth } from "#harness/mcp-auth.ts";
import type { McpEntry } from "#manifest/schema.ts";
import type { McpServer } from "#mcp/entry.ts";
import type { Scope } from "#scope.ts";
import type { UsageSource } from "#usage/model.ts";
import type { ConfigTable, ConfigValue } from "#util/config-value.ts";

/** A skill as a harness sees it on disk. */
export interface HarnessSkill {
  name: string;
  /** The directory the harness reads. For a linked skill this is the link, not its target. */
  dir: string;
}

/** A skill to install in a harness directory. */
export interface CanonicalSkill {
  name: string;
  /** The directory that supplies the skill's files. */
  dir: string;
  /** Former sources of installations that can still be replaced. */
  previousDirs?: ReadonlyArray<string>;
  /** Copy into the harness directory instead of linking. */
  copy: boolean;
  /** Explicit permission to replace a foreign target. */
  force?: boolean;
}

/** An MCP server as it is in a harness config file, in the harness's own form. */
export interface HarnessServer {
  name: string;
  config: ConfigValue;
}

/** Skill operations for a harness that supports skills. */
export interface SkillOperations {
  directory: (scope: Scope) => string;
  list: (scope: Scope) => Promise<Array<HarnessSkill>>;
  find: (scope: Scope, name: string) => Promise<HarnessSkill | undefined>;
  /** Makes a canonical skill available to the harness. */
  add: (scope: Scope, skill: CanonicalSkill) => Promise<void>;
  remove: (
    scope: Scope,
    name: string,
    source?: string,
    previousSources?: ReadonlyArray<string>
  ) => Promise<void>;
}

/**
 * Everything agentsrc knows about one harness. Only an adapter knows the harness's paths and
 * formats. `list` and `find` report what is on disk and never read `agents.lock`.
 */
export interface Adapter {
  id: HarnessId;
  /** True when the harness is opt-in and must be selected explicitly rather than auto-detected. */
  optIn?: boolean;
  /** Absent when subscription usage is unsupported. Each connection keeps one login for reads and claims. */
  usage?: UsageSource;
  /** True when the harness is installed on this machine. */
  detect: (scope?: Scope) => boolean;
  /** Absent for MCP-only targets that do not manage skills. */
  skills?: SkillOperations;
  mcp: {
    location: (scope: Scope) => string;
    /** Converts a scoped harness config to a manifest entry without resolving references. */
    import: (server: HarnessServer) => McpEntry;
    /** Check write prerequisites before any action is applied. `names` are the servers written. */
    prepare?: (scope: Scope, names: Array<string>) => Promise<void>;
    list: (scope: Scope) => Promise<Array<HarnessServer>>;
    find: (scope: Scope, name: string) => Promise<HarnessServer | undefined>;
    /** Converts a server to the harness's own form, or throws. Reads and writes nothing. */
    render: (server: McpServer) => ConfigTable;
    /** Writes the server into the harness config. Returns a description of where it went. */
    add: (scope: Scope, server: McpServer) => Promise<string>;
    remove: (scope: Scope, name: string) => Promise<void>;
    /** Absent when the harness has no CLI login/status command for remote MCP servers. */
    auth?: McpAuth;
    /** Shown when the harness requires manual in-app authentication instead of a CLI command. */
    manualAuthHint?: string;
    /** Custom drift comparison when live entries hold adapter-managed secrets or metadata. */
    isSameConfig?: (existing: ConfigValue, rendered: ConfigTable) => boolean;
    /**
     * When set, ownership for this adapter is tracked independently of `agents.lock`, rather than
     * inferred from `lock.mcp` alone.
     */
    isManaged?: (scope: Scope, name: string) => Promise<boolean>;
    /** True when this opt-in adapter owns at least one server in `scope`. */
    hasManaged?: (scope: Scope) => Promise<boolean>;
    /** Names currently owned by this adapter in `scope`, including any deleted outside agentsrc. */
    listManaged?: (scope: Scope) => Promise<Array<string>>;
    /** Releases an ownership claim without modifying the harness config. */
    release?: (scope: Scope, name: string) => Promise<void>;
    /** When set, returns false for scopes this adapter does not support. */
    supportsScope?: (scope: Scope) => boolean;
  };
}

/** An adapter that supports skills in addition to MCP servers. */
export type SkillAdapter = Adapter & { skills: SkillOperations };

export function hasSkills(adapter: Adapter): adapter is SkillAdapter {
  return adapter.skills !== undefined;
}

export const Adapters = {
  "claude-code": ClaudeCode,
  codex: Codex,
  opencode: OpenCode,
  antigravity: Antigravity,
  pi: Pi,
  "oh-my-pi": OhMyPi,
  t3code: T3Code,
} satisfies Record<HarnessId, Adapter>;

export const AllAdapters: Array<Adapter> = HarnessIds.map((id) => Adapters[id]);

export const AllSkillAdapters: Array<SkillAdapter> = AllAdapters.filter(hasSkills);

/**
 * The harnesses one entry installs into. `agents` on the entry wins over `agents` in the manifest,
 * which wins over the harnesses detected on this machine. The `--agent` flag then limits the
 * result. When nothing else names a harness, the flag alone decides.
 *
 * The result is empty when nothing is set and nothing is detected.
 */
export function selectAdapters(choice: {
  flag: Array<HarnessId> | undefined;
  entry: Array<HarnessId> | undefined;
  manifest: Array<HarnessId> | undefined;
}): Array<Adapter> {
  const declared = choice.entry ?? choice.manifest;
  const base = declared ?? choice.flag ?? detectHarnesses();
  const ids = choice.flag ? base.filter((id) => choice.flag?.includes(id)) : base;

  return ids.map((id) => Adapters[id]);
}

/** Like `selectAdapters`, restricted to harnesses that support skills. */
export function selectSkillAdapters(choice: {
  flag: Array<HarnessId> | undefined;
  entry: Array<HarnessId> | undefined;
  manifest: Array<HarnessId> | undefined;
}): Array<SkillAdapter> {
  return selectAdapters(choice).filter(hasSkills);
}

export function detectHarnesses(): Array<HarnessId> {
  return AllAdapters.flatMap((adapter) => (!adapter.optIn && adapter.detect() ? [adapter.id] : []));
}

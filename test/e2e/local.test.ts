import { beforeAll, expect, test } from "bun:test";
import { lstat, mkdir, realpath, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";

import type { AgentsLock } from "#lock/agents-lock.ts";
import { git } from "#test/conformance/source-fixture.ts";
import { buildCli, cliInvocation, createSandbox, runInvocation } from "#test/support/cli.ts";
import type { CliResult, Sandbox } from "#test/support/cli.ts";
import { stubClaude } from "#test/support/stub.ts";
import { readFileText, writeFiles } from "#test/support/temp.ts";

beforeAll(buildCli);

const Alpha = "---\nname: alpha\ndescription: Test alpha\n---\nAlpha\n";
const Beta = "---\nname: beta\ndescription: Test beta\n---\nBeta\n";
const Shared = 'agents = ["claude-code", "codex"]\n[skills]\nbeta = "../vendor/beta"\n';

/**
 * A committed checkout whose shared manifest installs `beta`, with `alpha` available as a source.
 * Pass null for a checkout without a shared manifest.
 */
async function createCheckout(shared: string | null = Shared) {
  const sandbox = await createSandbox();

  await writeFiles(sandbox.project, {
    "src/main.txt": "code\n",
    "vendor/alpha/SKILL.md": Alpha,
    "vendor/beta/SKILL.md": Beta,
  });

  if (shared !== null) {
    await writeFiles(sandbox.project, { ".agents/agents.toml": shared });
  }

  await git(sandbox.project, ["init", "--quiet"]);
  await git(sandbox.project, ["add", "--all"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Shared setup"]);

  return sandbox;
}

/** What `git status` would offer to commit in `dir`, the project by default, one path per line. */
async function getPublishable(sandbox: Sandbox, dir = sandbox.project) {
  const status = await git(dir, ["status", "--porcelain", "--untracked-files=all"]);

  return status
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.slice(3));
}

/** Fails the test unless the command exits with 0. */
async function expectSuccess(pending: Promise<CliResult>) {
  const result = await pending;
  expect(result.code).toBe(0);
}

/** Commits an ignore rule for Codex's project config, which local servers need. */
async function ignoreCodex(sandbox: Sandbox) {
  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex"]);
}

/** Read server operations independently of terminal formatting and adapter enumeration order. */
async function runWithReport(sandbox: Sandbox, args: Array<string>, env = {}) {
  const result = await sandbox.agents([...args, "--json"], env);
  const report: {
    changes: Array<{ kind: string; op: string; name: string; harnesses?: Array<string> }>;
    errors: Array<string>;
  } = JSON.parse(result.stdout);

  const changes = report.changes
    .filter((change) => change.kind === "mcp")
    .map(({ op, name, harnesses }) => ({ op, name, harnesses: harnesses?.toSorted() }));

  return { code: result.code, changes, errors: report.errors };
}

async function expectHandoff(sandbox: Sandbox, harnesses: Array<string>, env = {}) {
  const dry = await runWithReport(sandbox, ["sync", "--dry-run"], env);
  expect(dry.code).toBe(0);
  expect(dry.changes).toEqual([
    { op: "remove", name: "db", harnesses },
    { op: "add", name: "db", harnesses },
  ]);
  const synced = await runWithReport(sandbox, ["sync"], env);
  expect(synced.code).toBe(0);
  expect(synced.changes).toEqual(dry.changes);
}

/** Runs the CLI from `src`, so every command must find the project root above it. */
function runInSubdirectory(
  sandbox: Sandbox,
  args: Array<string>,
  env: Record<string, string> = {}
) {
  return sandbox.agentsIn(path.join(sandbox.project, "src"), args, env);
}

test("a local skill added from a subdirectory installs privately and Git offers none of its files", async () => {
  const sandbox = await createCheckout();
  const shared = await sandbox.agents(["sync"]);
  expect(shared.code).toBe(0);
  await git(sandbox.project, ["add", "--all"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Install shared"]);

  const added = await runInSubdirectory(sandbox, ["skills", "add", "../vendor/alpha", "-l"]);

  expect(added.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(Shared);
  expect(await readFileText(sandbox.project, ".agents/agents.local.toml")).toContain("alpha");
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await realpath(path.join(sandbox.project, ".claude/skills/alpha"))).toBe(
    await realpath(path.join(sandbox.project, ".agents/skills/alpha"))
  );
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).skills).toEqual([
    "beta",
  ]);
  expect(
    JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).skills
  ).toEqual(["alpha"]);
  expect(
    Object.keys(JSON.parse(await readFileText(sandbox.project, "skills-lock.json")).skills)
  ).toEqual(["beta"]);
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("sync applies both manifests, and list marks the local entries", async () => {
  const sandbox = await createCheckout();
  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[skills]\nalpha = "../vendor/alpha"\n',
  });

  const synced = await sandbox.agents(["sync"]);
  expect(synced.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(Beta);

  // The local manifest sets no `agents`, so it uses the shared ones and links into Claude Code.
  expect(await realpath(path.join(sandbox.project, ".claude/skills/alpha"))).toBe(
    await realpath(path.join(sandbox.project, ".agents/skills/alpha"))
  );

  await writeFiles(sandbox.project, { ".agents/skills/alpha/SKILL.md": "edited\n" });
  const restored = await sandbox.agents(["sync"]);
  expect(restored.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);

  const listed = await sandbox.agents(["skills", "list", "--json"]);

  const rows: Array<{ local?: boolean; name: string; source: string; status: string }> = JSON.parse(
    listed.stdout
  );

  const sources = await Promise.all(
    rows.map(async ({ source, ...row }) => ({
      ...row,
      contents: await readFileText(source, "SKILL.md"),
    }))
  );

  expect(sources).toEqual([
    { local: true, name: "alpha", contents: Alpha, status: "ok" },
    { name: "beta", contents: Beta, status: "ok" },
  ]);
});

test("a name cannot be both shared and local, even with --force", async () => {
  const sandbox = await createCheckout();
  await sandbox.agents(["sync"]);

  const local = await sandbox.agents(["skills", "add", "./vendor/beta", "--local", "--force"]);
  expect(local.code).toBe(1);
  expect(local.stderr).toContain("only one");
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();

  const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "--local"]);
  expect(added.code).toBe(0);
  const shared = await sandbox.agents(["skills", "add", "./vendor/alpha", "--force"]);
  expect(shared.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(Shared);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).skills).toEqual([
    "beta",
  ]);
});

test("removing a local skill deletes its files and gives its paths back to Git", async () => {
  const sandbox = await createCheckout();
  await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);

  const shared = await sandbox.agents(["skills", "remove", "alpha"]);
  expect(shared.code).toBe(2);
  expect(shared.stderr).toContain("--local");

  const removed = await sandbox.agents(["skills", "remove", "alpha", "-l"]);
  expect(removed.code).toBe(0);
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toThrow();
  await expect(lstat(path.join(sandbox.project, ".claude/skills/alpha"))).rejects.toThrow();

  // A shared skill of the same name must be publishable again.
  await writeFiles(sandbox.project, { ".agents/skills/alpha/SKILL.md": Alpha });
  expect(await getPublishable(sandbox)).toContain(".agents/skills/alpha/SKILL.md");
});

test("removing an in-place local skill releases its Git exclusion and preserves the source", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  const source = ".agents/skills/alpha/SKILL.md";
  await writeFiles(sandbox.project, { [source]: Alpha });

  await expectSuccess(sandbox.agents(["skills", "add", "./.agents/skills/alpha", "--local"]));
  expect(await getPublishable(sandbox)).not.toContain(source);

  await expectSuccess(sandbox.agents(["skills", "remove", "--local", "alpha"]));
  expect(await getPublishable(sandbox)).toContain(source);
  expect(await readFileText(sandbox.project, source)).toBe(Alpha);
});

test("changing a local skill source releases the former source's Git exclusion", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  const source = ".claude/skills/alpha/SKILL.md";
  await writeFiles(sandbox.project, { [source]: Alpha });

  await expectSuccess(sandbox.agents(["skills", "add", "./.claude/skills/alpha", "--local"]));
  expect(await getPublishable(sandbox)).not.toContain(source);

  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": 'agents = ["codex"]\n[skills]\nalpha = "../vendor/alpha"\n',
  });

  await expectSuccess(sandbox.agents(["sync"]));
  expect(await getPublishable(sandbox)).toContain(source);
  expect(await readFileText(sandbox.project, source)).toBe(Alpha);
});

test("a local skill cannot write into a path that Git tracks or that a link redirects", async () => {
  const tracked = await createCheckout();
  await writeFiles(tracked.project, { ".agents/skills/alpha/SKILL.md": "committed\n" });
  await git(tracked.project, ["add", "--all"]);
  await git(tracked.project, ["commit", "--quiet", "-m", "Commit a skill directory"]);

  // --force takes over an untracked skill directory, but never one that Git publishes.
  const intoTracked = await tracked.agents(["skills", "add", "./vendor/alpha", "-l", "--force"]);
  expect(intoTracked.code).toBe(1);
  expect(intoTracked.stderr).toContain("Git tracks .agents/skills/alpha/SKILL.md");
  expect(await readFileText(tracked.project, ".agents/skills/alpha/SKILL.md")).toBe("committed\n");
  await expect(lstat(path.join(tracked.project, ".agents/agents.local.toml"))).rejects.toThrow();

  const linked = await createCheckout();
  const elsewhere = path.join(linked.home, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  await symlink(elsewhere, path.join(linked.project, ".claude"));

  const throughLink = await linked.agents(["skills", "add", "./vendor/alpha", "-l"]);
  expect(throughLink.code).toBe(1);
  expect(throughLink.stderr).toContain("symbolic link");
  await expect(lstat(path.join(linked.project, ".agents/agents.local.toml"))).rejects.toThrow();
  await expect(lstat(path.join(elsewhere, "skills"))).rejects.toThrow();
});

test("--local is rejected without a source", async () => {
  const sandbox = await createCheckout();

  const install = await sandbox.agents(["mcp", "install", "--local"]);
  expect(install.code).toBe(2);

  // `--list` keeps listing the source; `-l` now means local.
  const listed = await sandbox.agents(["skills", "add", "./vendor", "--list"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain("alpha");
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();
});

test("--global with --local uses the home manifest and global harness destinations", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": Alpha });
  const shared = 'agents = ["claude-code", "codex"]\n';
  await writeFiles(sandbox.home, { ".agents/agents.toml": shared });
  const cliEnv = await stubClaude(sandbox);

  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha", "--local", "--global"]));
  await expectSuccess(sandbox.agents(["mcp", "install", "-g", "-l", "db", "--", "db"], cliEnv));

  const manifest = await readFileText(sandbox.home, ".agents/agents.local.toml");
  expect(manifest).toContain("alpha");
  expect(manifest).toContain("[mcp.db]");
  expect(await readFileText(sandbox.home, ".agents/agents.toml")).toBe(shared);
  expect(await readFileText(sandbox.home, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await readFileText(sandbox.home, ".codex/config.toml")).toContain("[mcp_servers.db]");
  const claude = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  expect(claude.mcpServers.db.command).toBe("db");
  await expect(lstat(path.join(sandbox.project, ".agents"))).rejects.toThrow();

  const skills = await sandbox.agents(["skills", "list", "-g", "--json"]);
  expect(JSON.parse(skills.stdout)).toEqual([
    expect.objectContaining({ local: true, name: "alpha", status: "ok" }),
  ]);
  const mcp = await sandbox.agents(["mcp", "list", "-g", "--json"], cliEnv);
  expect(JSON.parse(mcp.stdout)).toEqual([
    expect.objectContaining({ local: true, name: "db", status: "ok" }),
  ]);

  const duplicate = await sandbox.agents(["mcp", "add", "-g", "--force", "db", "--", "other"]);
  expect(duplicate.code).toBe(1);
  expect(duplicate.stderr).toContain("used by both");
  expect(await readFileText(sandbox.home, ".agents/agents.toml")).toBe(shared);

  await expectSuccess(sandbox.agents(["skills", "remove", "-g", "-l", "alpha"]));
  await expect(lstat(path.join(sandbox.home, ".agents/skills/alpha"))).rejects.toThrow();

  // A global sync also cleans up local entries after their manifest is deleted.
  await rm(path.join(sandbox.home, ".agents/agents.local.toml"));
  await expectSuccess(sandbox.agents(["sync", "-g"], cliEnv));
  expect(await readFileText(sandbox.home, ".codex/config.toml")).not.toContain("mcp_servers.db");
  expect(JSON.parse(await readFileText(sandbox.home, ".claude.json")).mcpServers).toEqual({});
});

test.each([
  ["skills install", ["skills", "install"]],
  ["sync", ["sync"]],
] as const)("global %s previews a skill moving to the local manifest", async (_name, command) => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": Alpha });
  const shared = 'agents = ["codex"]\n';
  await writeFiles(sandbox.home, { ".agents/agents.toml": shared });
  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha", "-g"]));

  const manifest = await readFileText(sandbox.home, ".agents/agents.toml");
  const before = await readFileText(sandbox.home, ".agents/agents.lock");
  await writeFiles(sandbox.home, {
    ".agents/agents.local.toml": manifest,
    ".agents/agents.toml": shared,
  });

  const dryRun = await sandbox.agents([...command, "-g", "--dry-run", "--json"]);
  expect(dryRun.code).toBe(0);
  expect(JSON.parse(dryRun.stdout).changes).toEqual([
    expect.objectContaining({ kind: "skill", name: "alpha", op: "remove" }),
    expect.objectContaining({ kind: "skill", name: "alpha", op: "add" }),
  ]);
  expect(await readFileText(sandbox.home, ".agents/agents.lock")).toBe(before);
  expect(await readFileText(sandbox.home, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  await expect(lstat(path.join(sandbox.home, ".agents/agents.local.lock"))).rejects.toThrow();

  await expectSuccess(sandbox.agents([...command, "-g"]));
  const listed = await sandbox.agents(["skills", "list", "-g", "--json"]);
  expect(JSON.parse(listed.stdout)).toEqual([
    expect.objectContaining({ local: true, name: "alpha", status: "ok" }),
  ]);
});

/** Start the contender while Claude holds the first writer's uncommitted config. */
async function competingAdds(
  sandbox: Sandbox,
  env: Record<string, string>,
  first: { cwd: string; args: Array<string> },
  second: { cwd: string; args: Array<string> }
) {
  const contender = await cliInvocation(sandbox.home, second.cwd, second.args, env);
  let pending: Promise<CliResult> | undefined;
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      pending ??= runInvocation(contender);
      return new Response(null, { status: 204 });
    },
  });

  try {
    const result = await sandbox.agentsIn(first.cwd, first.args, {
      ...env,
      CLAUDE_STUB_GATE: gate.url.href,
    });
    if (!pending) {
      throw new Error(`Claude never reached the first write. ${result.stderr}`);
    }

    return [result, await pending] as const;
  } finally {
    await gate.stop(true);
  }
}

test("concurrent global MCP adds to both manifests preserve both servers", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.home, { ".agents/agents.toml": 'agents = ["claude-code"]\n' });
  const lock = path.join(sandbox.home, ".agentsrc.write.lock");
  const cliEnv = { ...(await stubClaude(sandbox)), CLAUDE_STUB_LOCK: lock };

  const results = await competingAdds(
    sandbox,
    cliEnv,
    { cwd: sandbox.project, args: ["mcp", "add", "-g", "team", "--", "team"] },
    { cwd: sandbox.project, args: ["mcp", "add", "-g", "-l", "mine", "--", "mine"] }
  );

  expect(results.map((result) => result.code)).toEqual([0, 0]);
  expect(await Bun.file(lock).exists()).toBe(false);
  const claude = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  expect(Object.keys(claude.mcpServers).toSorted()).toEqual(["mine", "team"]);
  const global = JSON.parse(await readFileText(sandbox.home, ".agents/agents.lock"));
  const local = JSON.parse(await readFileText(sandbox.home, ".agents/agents.local.lock"));
  expect(Object.keys(global.mcp)).toEqual(["team"]);
  expect(Object.keys(local.mcp)).toEqual(["mine"]);
});

test("a local Codex server needs an ignored config and fails before any write otherwise", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');

  const refused = await sandbox.agents(["mcp", "add", "--local", "private-db", "--", "db"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("Git does not ignore");
  await expect(lstat(path.join(sandbox.project, ".codex/config.toml"))).rejects.toThrow();
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();

  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex"]);

  const added = await sandbox.agents(["mcp", "add", "--local", "private-db", "--", "db"]);
  expect(added.code).toBe(0);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("private-db");
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe('agents = ["codex"]\n');
  expect(await getPublishable(sandbox)).toEqual([]);

  const listed = await sandbox.agents(["mcp", "list", "--json"]);
  const rows = JSON.parse(listed.stdout);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ local: true, name: "private-db", status: "ok" });
});

test("a Claude Code local server uses the CLI's local scope and stays in sync", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');

  const cliEnv = await stubClaude(sandbox);

  await sandbox.agents(["sync"], cliEnv);
  await git(sandbox.project, ["add", "--all"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Install shared"]);

  const added = await runInSubdirectory(
    sandbox,
    ["mcp", "add", "-l", "private-db", "--", "db"],
    cliEnv
  );

  expect(added.code).toBe(0);
  await expect(lstat(path.join(sandbox.project, ".mcp.json"))).rejects.toThrow();
  const synced = await sandbox.agents(["sync"], cliEnv);
  expect(synced.code).toBe(0);
  const removed = await sandbox.agents(["mcp", "remove", "-l", "private-db"], cliEnv);
  expect(removed.code).toBe(0);

  const log = await readFileText(sandbox.home, "argv.jsonl");

  const calls = Bun.JSONL.parseChunk(log);
  expect(calls.done).toBe(true);

  // The second sync finds the stored server current, so the CLI is called once to add, once to remove.
  expect(calls.values).toEqual([
    ["mcp", "add-json", "--scope", "local", "--", "private-db", '{"command":"db"}'],
    ["mcp", "remove", "--scope", "local", "--", "private-db"],
  ]);
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("a shared init imports nothing that the local manifest owns", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');
  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex"]);
  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]));
  await expectSuccess(sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"]));
  await git(sandbox.project, ["rm", "--quiet", ".agents/agents.toml"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Start over"]);
  await writeFiles(sandbox.project, {
    ".codex/config.toml": `${await readFileText(sandbox.project, ".codex/config.toml")}\n[mcp_servers.team-db]\ncommand = "team"\n`,
  });
  // A link under another name shows the same private skill.
  await symlink("alpha", path.join(sandbox.project, ".agents/skills/renamed"));
  expect(await readFileText(sandbox.project, ".agents/skills/renamed/SKILL.md")).toBe(Alpha);

  const result = await sandbox.agents(["init", "--skill", "*", "--mcp", "*", "--yes"]);

  expect(result.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(manifest).toContain("team-db");
  expect(manifest).not.toContain("alpha");
  expect(manifest).not.toContain("renamed");
  expect(manifest).not.toContain("private-db");
});

test("a linked local manifest or lock is refused before a write reaches the file it points to", async () => {
  const sandbox = await createCheckout();
  const team = '{"version":1,"skills":[],"mcp":{}}\n';
  await writeFiles(sandbox.project, { "team.json": team, "team.toml": "[skills]\n" });
  await git(sandbox.project, ["add", "team.json", "team.toml"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Track files"]);

  const manifest = path.join(sandbox.project, ".agents/agents.local.toml");
  await symlink("../team.toml", manifest);
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);
  expect(added.code).toBe(1);
  expect(added.stderr).toContain("symbolic link");

  await rm(manifest);
  await symlink("../team.json", path.join(sandbox.project, ".agents/agents.local.lock"));
  const synced = await sandbox.agents(["sync"]);
  expect(synced.code).toBe(1);
  expect(synced.stderr).toContain("symbolic link");

  expect(await readFileText(sandbox.project, "team.json")).toBe(team);
  expect(await readFileText(sandbox.project, "team.toml")).toBe("[skills]\n");
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toThrow();
});

test("a .gitignore rule that publishes a local path stops the local layer before any write", async () => {
  const sandbox = await createCheckout();
  await writeFiles(sandbox.project, { ".gitignore": "!/.agents/skills/alpha\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Publish alpha"]);
  const exclude = await readFileText(sandbox.project, ".git/info/exclude");

  const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);

  expect(added.code).toBe(1);
  expect(added.stderr).toContain("Git does not ignore .agents/skills/alpha");
  expect(await readFileText(sandbox.project, ".git/info/exclude")).toBe(exclude);
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toThrow();
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("worktrees share info/exclude, so a path stays private while any worktree still uses it", async () => {
  const sandbox = await createCheckout();
  const linked = path.join(sandbox.home, "linked");
  await git(sandbox.project, ["worktree", "add", "--quiet", linked]);

  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]));
  await expectSuccess(sandbox.agentsIn(linked, ["skills", "add", "./vendor/alpha", "-l"]));
  await expectSuccess(sandbox.agents(["skills", "remove", "alpha", "-l"]));

  expect(await getPublishable(sandbox, linked)).toEqual([]);

  // A shared alpha here would be hidden from Git by the linked worktree's exclusion.
  const shared = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(shared.code).toBe(1);
  expect(shared.stderr).toContain("keeps it private");
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(Shared);

  await expectSuccess(sandbox.agentsIn(linked, ["skills", "remove", "alpha", "-l"]));
  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha"]));
  expect(await getPublishable(sandbox)).toContain(".agents/skills/alpha/SKILL.md");
});

test("local cleanup never deletes a staged file or a copy behind a linked directory", async () => {
  const sandbox = await createCheckout();
  await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);
  await git(sandbox.project, ["add", "--force", ".agents/skills/alpha/SKILL.md"]);

  const removed = await sandbox.agents(["skills", "remove", "alpha", "-l"]);
  expect(removed.code).toBe(1);
  expect(removed.stderr).toContain("Git tracks .agents/skills/alpha/SKILL.md");
  expect(await readFileText(sandbox.project, ".agents/agents.local.toml")).toContain("alpha");
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);

  await rm(path.join(sandbox.project, ".agents/agents.local.toml"));
  const synced = await sandbox.agents(["sync"]);
  expect(synced.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await git(sandbox.project, ["diff", "--cached", "--name-only"])).toContain(
    "alpha/SKILL.md"
  );

  const linked = await createCheckout();
  await linked.agents(["skills", "add", "./vendor/alpha", "-l"]);
  const elsewhere = path.join(linked.home, "elsewhere");
  await rename(path.join(linked.project, ".claude"), elsewhere);
  await symlink(elsewhere, path.join(linked.project, ".claude"));
  // Dropping Claude Code would remove its link, which is now behind a linked directory.
  await writeFiles(linked.project, {
    ".agents/agents.local.toml": 'agents = ["codex"]\n[skills]\nalpha = "../vendor/alpha"\n',
  });

  const dropped = await linked.agents(["sync"]);
  expect(dropped.code).toBe(1);
  expect(dropped.stderr).toContain("symbolic link");
  const kept = await lstat(path.join(elsewhere, "skills/alpha"));
  expect(kept.isSymbolicLink()).toBe(true);
});

test("a deleted local manifest is cleaned up from a subdirectory of a checkout without a shared one", async () => {
  const sandbox = await createCheckout(null);
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);
  expect(added.code).toBe(0);
  await rm(path.join(sandbox.project, ".agents/agents.local.toml"));

  expect(await Bun.file(path.join(sandbox.project, ".agents/agents.toml")).exists()).toBe(false);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  const synced = await runInSubdirectory(sandbox, ["sync"]);

  expect(synced.code).toBe(0);
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toThrow();
  expect(
    JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).skills
  ).toEqual([]);
});

test("a shared name that only stale local ownership holds is handed over by sync", async () => {
  const sandbox = await createCheckout();
  await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);
  await rm(path.join(sandbox.project, ".agents/agents.local.toml"));
  // Upstream now declares alpha in the shared manifest.
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `${Shared}alpha = "../vendor/alpha"\n`,
  });

  const frozen = await sandbox.agents(["sync", "--frozen-lockfile"]);
  expect(frozen.code).toBe(1);
  expect(frozen.stderr).toContain("alpha is in agents.lock but not in the manifest");

  const dry = await sandbox.agents(["sync", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(`${dry.stdout}${dry.stderr}`).toContain("alpha");
  expect(
    JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).skills
  ).toEqual(["alpha"]);

  const synced = await sandbox.agents(["sync"]);
  expect(synced.code).toBe(0);
  expect(
    JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).skills
  ).toEqual([]);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).skills).toEqual([
    "alpha",
    "beta",
  ]);
  expect(await getPublishable(sandbox)).toContain(".agents/skills/alpha/SKILL.md");
});

test("Claude Code local servers of every worktree share the main worktree's key and owner", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  const cliEnv = await stubClaude(sandbox);
  const linked = path.join(sandbox.home, "linked");
  await git(sandbox.project, ["worktree", "add", "--quiet", linked]);

  const added = await sandbox.agentsIn(
    linked,
    ["mcp", "add", "-l", "private-db", "--", "db"],
    cliEnv
  );

  expect(added.code).toBe(0);

  const config = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  const key = await realpath(sandbox.project);
  expect(Object.keys(config.projects)).toEqual([key]);

  const listed = await sandbox.agentsIn(linked, ["mcp", "list", "--json"], cliEnv);
  expect(JSON.parse(listed.stdout)).toMatchObject([
    { local: true, name: "private-db", status: "ok" },
  ]);

  // The main worktree can neither take over nor replace the linked worktree's server.
  const taken = await sandbox.agents(
    ["mcp", "add", "-l", "private-db", "--force", "--", "other"],
    cliEnv
  );

  expect(taken.code).toBe(1);
  expect(taken.stderr).toContain("belongs to the local manifest of the project");

  const after = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  expect(after.projects[key].mcpServers["private-db"].command).toBe("db");

  const removed = await sandbox.agentsIn(linked, ["mcp", "remove", "-l", "private-db"], cliEnv);
  expect(removed.code).toBe(0);
  const emptied = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  expect(emptied.projects[key].mcpServers).toEqual({});
});

test("a Claude Code config inside the checkout stops a local server before the CLI runs", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  const cliEnv = await stubClaude(sandbox);
  const inside = path.join(sandbox.project, "claude-config");

  const added = await sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"], {
    ...cliEnv,
    CLAUDE_CONFIG_DIR: inside,
  });

  expect(added.code).toBe(1);
  expect(added.stderr).toContain("Git does not ignore");
  await expect(lstat(path.join(sandbox.home, "argv.jsonl"))).rejects.toThrow();
  await expect(lstat(inside)).rejects.toThrow();
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("a server written before another harness failed stays owned by the local layer", async () => {
  const sandbox = await createCheckout('agents = ["codex", "claude-code"]\n');
  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex"]);
  const cliEnv = await stubClaude(sandbox);

  const failed = await sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"], {
    ...cliEnv,
    CLAUDE_STUB_FAIL: "1",
  });

  expect(failed.code).toBe(1);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("private-db");
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock"));
  expect(Object.keys(lock.mcp)).toEqual(["private-db"]);

  // A shared listing does not offer it for import, and the next sync removes it.
  const listed = await sandbox.agents(["mcp", "list", "--json"], cliEnv);
  expect(JSON.parse(listed.stdout)).toEqual([]);
  const synced = await sandbox.agents(["sync"], cliEnv);
  expect(synced.code).toBe(0);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).not.toContain("private-db");

  const retried = await sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"], cliEnv);
  expect(retried.code).toBe(0);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("private-db");
});

test("a shared server that only stale local ownership holds is handed over by sync", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');
  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex"]);
  await expectSuccess(sandbox.agents(["mcp", "add", "-l", "db", "--", "private"]));
  await rm(path.join(sandbox.project, ".agents/agents.local.toml"));
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": 'agents = ["codex"]\n[mcp.db]\ncommand = "team"\n',
  });

  const dry = await sandbox.agents(["sync", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("private");

  await expectSuccess(sandbox.agents(["sync"]));
  const config = await readFileText(sandbox.project, ".codex/config.toml");
  expect(config).toContain("team");
  expect(config).not.toContain("private");
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock"));
  expect(lock.mcp).toEqual({});
});

test("a relative CLAUDE_CONFIG_DIR is checked and written where agentsrc runs, not at the root", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  await writeFiles(sandbox.project, { ".gitignore": "/src/.private/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore the private config"]);
  const cliEnv = { ...(await stubClaude(sandbox)), CLAUDE_CONFIG_DIR: ".private" };

  const added = await runInSubdirectory(
    sandbox,
    ["mcp", "add", "-l", "private-db", "--", "db"],
    cliEnv
  );

  expect(added.code).toBe(0);
  const config = JSON.parse(await readFileText(sandbox.project, "src/.private/.claude.json"));
  expect(config.projects[await realpath(sandbox.project)].mcpServers["private-db"].command).toBe(
    "db"
  );
  await expect(lstat(path.join(sandbox.project, ".private"))).rejects.toThrow();
  const listed = await runInSubdirectory(sandbox, ["mcp", "list", "--json"], cliEnv);
  expect(JSON.parse(listed.stdout)).toMatchObject([{ name: "private-db", status: "ok" }]);
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("a Claude Code config directory whose name starts with .. is still inside the checkout", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  const cliEnv = await stubClaude(sandbox);

  const added = await sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"], {
    ...cliEnv,
    CLAUDE_CONFIG_DIR: path.join(sandbox.project, "..claude"),
  });

  expect(added.code).toBe(1);
  expect(added.stderr).toContain("Git does not ignore");
  await expect(lstat(path.join(sandbox.home, "argv.jsonl"))).rejects.toThrow();
  expect(await getPublishable(sandbox)).toEqual([]);
});

test("a worktree moved with git keeps its private paths, and a pruned one gives them up", async () => {
  const sandbox = await createCheckout();
  const linked = path.join(sandbox.home, "linked");
  const moved = path.join(sandbox.home, "moved");
  await git(sandbox.project, ["worktree", "add", "--quiet", linked]);
  await expectSuccess(sandbox.agentsIn(linked, ["skills", "add", "./vendor/alpha", "-l"]));
  await git(sandbox.project, ["worktree", "move", linked, moved]);

  // Another worktree's local layer rewrites the registry and the exclusions.
  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]));
  await expectSuccess(sandbox.agents(["skills", "remove", "alpha", "-l"]));

  expect(await getPublishable(sandbox, moved)).toEqual([]);
  const shared = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(shared.code).toBe(1);
  expect(shared.stderr).toContain(`project ${await realpath(moved)} keeps it private`);

  await rm(moved, { force: true, recursive: true });
  await git(sandbox.project, ["worktree", "prune"]);
  await expectSuccess(sandbox.agents(["skills", "add", "./vendor/alpha"]));
  expect(await getPublishable(sandbox)).toContain(".agents/skills/alpha/SKILL.md");
});

test("separate projects in one worktree own their Claude Code local servers separately", async () => {
  const sandbox = await createCheckout(null);
  const manifest = 'agents = ["claude-code"]\n';
  await writeFiles(sandbox.project, {
    "one/.agents/agents.toml": manifest,
    "two/.agents/agents.toml": manifest,
  });
  await git(sandbox.project, ["add", "--all"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Two projects"]);
  const cliEnv = await stubClaude(sandbox);
  const one = path.join(sandbox.project, "one");
  const two = path.join(sandbox.project, "two");
  const key = await realpath(sandbox.project);

  await expectSuccess(sandbox.agentsIn(one, ["mcp", "add", "-l", "db", "--", "first"], cliEnv));

  const taken = await sandbox.agentsIn(
    two,
    ["mcp", "add", "-l", "--force", "db", "--", "second"],
    cliEnv
  );

  expect(taken.code).toBe(1);
  expect(taken.stderr).toContain(
    `belongs to the local manifest of the project ${path.join(key, "one")}`
  );
  expect(await readLocalServers(sandbox)).toEqual({ db: "first" });

  // A local manifest that declares the name in the other project cannot take it over either.
  await writeFiles(two, { ".agents/agents.local.toml": '[mcp.db]\ncommand = "second"\n' });
  const synced = await sandbox.agentsIn(two, ["sync", "--force"], cliEnv);
  expect(synced.code).toBe(1);
  expect(await readLocalServers(sandbox)).toEqual({ db: "first" });
  await rm(path.join(two, ".agents/agents.local.toml"));
  await expectSuccess(sandbox.agentsIn(two, ["sync"], cliEnv));
  expect(await readLocalServers(sandbox)).toEqual({ db: "first" });

  await expectSuccess(sandbox.agentsIn(one, ["mcp", "remove", "-l", "db"], cliEnv));
  expect(await readLocalServers(sandbox)).toEqual({});
  await expectSuccess(sandbox.agentsIn(two, ["mcp", "add", "-l", "db", "--", "second"], cliEnv));
  expect(await readLocalServers(sandbox)).toEqual({ db: "second" });
  // Each project has its own shared lock; no local file is offered.
  const publishable = await getPublishable(sandbox);
  expect(publishable.filter((file) => file.includes("local"))).toEqual([]);
});

test("a dry run plans a local-to-shared MCP handoff as sync applies it", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');
  await ignoreCodex(sandbox);
  await expectSuccess(sandbox.agents(["mcp", "add", "-l", "db", "--", "team"]));
  await rm(path.join(sandbox.project, ".agents/agents.local.toml"));
  // The shared manifest now declares the same server, so its config does not change.
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": 'agents = ["codex"]\n[mcp.db]\ncommand = "team"\n',
  });

  const preview = await sandbox.agents(["sync", "--dry-run"]);
  expect(preview.code).toBe(0);
  expect(preview.stderr).toContain("Would Remove 1 MCP Server");
  expect(preview.stderr).toContain("Would Add 1 MCP Server");
  expect(preview.stderr).toContain("db");
  await expectHandoff(sandbox, ["codex"]);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("team");
  expect(
    Object.keys(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).mcp)
  ).toEqual(["db"]);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).mcp).toEqual(
    {}
  );
});

test("a dry run plans a shared-to-local MCP handoff as sync applies it", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n[mcp.db]\ncommand = "team"\n');
  await ignoreCodex(sandbox);
  await expectSuccess(sandbox.agents(["sync"]));
  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[mcp.db]\ncommand = "team"\n',
    ".agents/agents.toml": 'agents = ["codex"]\n',
  });

  await expectHandoff(sandbox, ["codex"]);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).mcp).toEqual({});
  expect(
    Object.keys(JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).mcp)
  ).toEqual(["db"]);
});

test("a dry run limited by --agent agrees with sync about an MCP handoff", async () => {
  const sandbox = await createCheckout(
    'agents = ["codex", "claude-code"]\n[mcp.db]\ncommand = "team"\n'
  );

  await ignoreCodex(sandbox);
  const cliEnv = await stubClaude(sandbox);
  await expectSuccess(sandbox.agents(["sync"], cliEnv));
  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[mcp.db]\ncommand = "team"\n',
    ".agents/agents.toml": 'agents = ["codex", "claude-code"]\n',
  });

  // .mcp.json still holds the shared server, so the shared lock keeps the name and the local layer
  // cannot use it yet. The real run plans first, so it fails before it removes the shared server.
  const dryLimited = await runWithReport(sandbox, ["sync", "--dry-run", "-a", "codex"], cliEnv);
  expect(dryLimited.changes).toEqual([{ op: "remove", name: "db", harnesses: ["codex"] }]);
  expect(dryLimited.code).toBe(1);
  expect(dryLimited.errors).toEqual([expect.stringContaining("used by both")]);
  const limited = await runWithReport(sandbox, ["sync", "-a", "codex"], cliEnv);
  expect(limited.code).toBe(1);
  expect(limited.errors).toEqual([expect.stringContaining("used by both")]);
  expect(limited.changes).toEqual([]);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("team");

  await expectHandoff(sandbox, ["claude-code", "codex"], cliEnv);
});

test("a Claude Code config in another worktree or repository, or behind a link, stops a local server", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n');
  await writeFiles(sandbox.project, { ".gitignore": "/nested/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore the nested repository"]);
  const cliEnv = await stubClaude(sandbox);
  const linked = path.join(sandbox.home, "linked");
  await git(sandbox.project, ["worktree", "add", "--quiet", linked]);
  // The checkout ignores the nested repository, but the nested repository itself publishes it.
  const nested = path.join(sandbox.project, "nested");
  await mkdir(nested);
  await git(nested, ["init", "--quiet"]);
  // A link whose target does not exist yet: the CLI would create the target in the worktree.
  const link = path.join(sandbox.home, "config-link");
  await symlink(path.join(linked, ".private"), link);

  const configs = [path.join(linked, ".private"), link, path.join(nested, ".private")];

  for (const config of configs) {
    // oxlint-disable-next-line no-await-in-loop
    const added = await sandbox.agents(["mcp", "add", "-l", "private-db", "--", "db"], {
      ...cliEnv,
      CLAUDE_CONFIG_DIR: config,
    });

    expect(added.code).toBe(1);
    expect(added.stderr).toContain("Git does not ignore");
  }

  await expect(lstat(path.join(sandbox.home, "argv.jsonl"))).rejects.toThrow();
  await expect(lstat(path.join(linked, ".private"))).rejects.toThrow();
  await expect(lstat(path.join(nested, ".private"))).rejects.toThrow();
  expect(await getPublishable(sandbox, linked)).toEqual([]);
  expect(await getPublishable(sandbox, nested)).toEqual([]);
});

/** A checkout with one project per name, each with a shared manifest for Claude Code. */
async function createProjects(names: Array<string>) {
  const sandbox = await createCheckout(null);

  await writeFiles(
    sandbox.project,
    Object.fromEntries(
      names.map((name) => [`${name}/.agents/agents.toml`, 'agents = ["claude-code"]\n'])
    )
  );

  await git(sandbox.project, ["add", "--all"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Projects"]);

  return sandbox;
}

/** The commands of the local servers that Claude Code stores for the checkout, by name. */
async function readLocalServers(sandbox: Sandbox) {
  const config = JSON.parse(await readFileText(sandbox.home, ".claude.json"));
  const key = await realpath(sandbox.project);
  const servers: Record<string, { command: string }> = config.projects[key].mcpServers;

  return Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, entry.command]));
}

test("concurrent local adds of one name from two projects leave one owner and one server", async () => {
  const sandbox = await createProjects(["one", "two"]);
  const lock = path.join(sandbox.project, ".git/agentsrc/local.lock");
  const cliEnv = { ...(await stubClaude(sandbox)), CLAUDE_STUB_LOCK: lock };
  const one = path.join(sandbox.project, "one");
  const two = path.join(sandbox.project, "two");

  const [owner, contender] = await competingAdds(
    sandbox,
    cliEnv,
    { cwd: one, args: ["mcp", "add", "-l", "--force", "db", "--", "one"] },
    { cwd: two, args: ["mcp", "add", "-l", "--force", "db", "--", "two"] }
  );

  expect(await Bun.file(lock).exists()).toBe(false);
  expect(owner.code).toBe(0);
  expect(contender.code).toBe(1);
  expect(contender.stderr).toContain("belongs to the local manifest of the project");
  expect(await readLocalServers(sandbox)).toEqual({ db: "one" });

  // The losing run wrote no server and no manifest entry.
  const log = await readFileText(sandbox.home, "argv.jsonl");
  const calls = log.trim().split("\n");
  expect(calls.filter((call) => call.includes("add-json"))).toHaveLength(1);
  await expect(lstat(path.join(two, ".agents/agents.local.toml"))).rejects.toThrow();
  const publishable = await getPublishable(sandbox);
  expect(publishable.filter((file) => file.includes("local"))).toEqual([]);

  // Once the winner gives the name up, the other project can retry.
  await expectSuccess(sandbox.agentsIn(one, ["mcp", "remove", "-l", "db"], cliEnv));

  await expectSuccess(sandbox.agentsIn(two, ["mcp", "add", "-l", "db", "--", "two"], cliEnv));

  expect(await readLocalServers(sandbox)).toEqual({ db: "two" });
});

test("concurrent local adds from several projects keep every local file out of Git", async () => {
  const names = ["one", "two", "three", "four"];
  const sandbox = await createProjects(names);
  const cliEnv = await stubClaude(sandbox);

  const results = await Promise.all(
    names.map((name) =>
      sandbox.agentsIn(
        path.join(sandbox.project, name),
        ["mcp", "add", "-l", `db-${name}`, "--", name],
        cliEnv
      )
    )
  );

  expect(results.map((result) => result.code)).toEqual(names.map(() => 0));

  expect(await readLocalServers(sandbox)).toEqual(
    Object.fromEntries(names.map((name) => [`db-${name}`, name]))
  );

  // Each project's manifest and lock stay excluded although the runs edited the registry together.
  const publishable = await getPublishable(sandbox);
  expect(publishable.filter((file) => file.includes("local"))).toEqual([]);

  for (const name of names) {
    // oxlint-disable-next-line no-await-in-loop
    expect(await readFileText(sandbox.project, `${name}/.agents/agents.local.toml`)).toContain(
      `db-${name}`
    );
  }
});

test("a shared-to-local MCP handoff into a config that Git publishes fails before any change", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n[mcp.db]\ncommand = "team"\n');
  await expectSuccess(sandbox.agents(["sync"]));
  const before = await readFileText(sandbox.project, ".codex/config.toml");
  expect(before).toContain("team");

  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[mcp.db]\ncommand = "team"\n',
    ".agents/agents.toml": 'agents = ["codex"]\n',
  });

  const dry = await sandbox.agents(["sync", "--dry-run"]);
  expect(dry.code).toBe(1);
  expect(dry.stderr).toContain("Git does not ignore");

  for (const args of [["sync"], ["mcp", "install"]]) {
    // oxlint-disable-next-line no-await-in-loop
    const run = await runWithReport(sandbox, args);
    expect(run.code).toBe(1);
    expect(run.errors).toEqual([expect.stringContaining("Git does not ignore")]);
    expect(run.changes).toEqual([]);
    // oxlint-disable-next-line no-await-in-loop
    expect(await readFileText(sandbox.project, ".codex/config.toml")).toBe(before);
    // oxlint-disable-next-line no-await-in-loop
    const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
    expect(Object.keys(lock.mcp)).toEqual(["db"]);
    // oxlint-disable-next-line no-await-in-loop
    await expect(lstat(path.join(sandbox.project, ".agents/agents.local.lock"))).rejects.toThrow();
  }

  // Once Git ignores the config, the handoff goes through.
  await ignoreCodex(sandbox);
  await expectSuccess(sandbox.agents(["sync"]));
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("team");
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).mcp).toEqual({});
  expect(
    Object.keys(JSON.parse(await readFileText(sandbox.project, ".agents/agents.local.lock")).mcp)
  ).toEqual(["db"]);
});

test("a handoff whose local lock a .gitignore rule publishes fails before any change", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n[mcp.db]\ncommand = "team"\n');
  await writeFiles(sandbox.project, { ".gitignore": ".codex/\n!/.agents/agents.local.lock\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore Codex, publish the local lock"]);
  await expectSuccess(sandbox.agents(["sync"]));
  const before = await readFileText(sandbox.project, ".codex/config.toml");

  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[mcp.db]\ncommand = "team"\n',
    ".agents/agents.toml": 'agents = ["codex"]\n',
  });

  for (const args of [["sync", "--dry-run"], ["sync"], ["mcp", "install"]]) {
    // oxlint-disable-next-line no-await-in-loop
    const run = await runWithReport(sandbox, args);
    expect(run.code).toBe(1);
    expect(run.errors).toEqual([
      expect.stringContaining("Git does not ignore .agents/agents.local.lock"),
    ]);
    // A dry run reports the shared step's plan before the local step fails; a real run applies none.
    expect(run.changes).toEqual(
      args.includes("--dry-run") ? [{ op: "remove", name: "db", harnesses: ["codex"] }] : []
    );
    // oxlint-disable-next-line no-await-in-loop
    expect(await readFileText(sandbox.project, ".codex/config.toml")).toBe(before);
    // oxlint-disable-next-line no-await-in-loop
    const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
    expect(Object.keys(lock.mcp)).toEqual(["db"]);
  }

  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.lock"))).rejects.toThrow();
});

/** A restricted PATH that keeps Node and Git available without Claude. */
async function getPathWithoutClaude(sandbox: Sandbox) {
  const tools = ["node", "git"].map((name) => {
    const found = Bun.which(name);

    if (found === null) {
      throw new Error(`The test needs ${name} on PATH.`);
    }

    return { executable: found, name };
  });

  // Git for Windows needs the installation layout around git.exe.
  if (process.platform === "win32") {
    const directories = new Set(tools.map(({ executable }) => path.dirname(executable)));

    return { PATH: [...directories].join(path.delimiter) };
  }

  const bin = path.join(sandbox.home, "no-claude-bin");
  await mkdir(bin);
  await Promise.all(tools.map(({ executable, name }) => symlink(executable, path.join(bin, name))));

  return { PATH: bin };
}

test("a handoff to a local Claude Code server without the claude command fails before any change", async () => {
  const sandbox = await createCheckout('agents = ["claude-code"]\n[mcp.db]\ncommand = "team"\n');
  await expectSuccess(sandbox.agents(["sync"]));
  const before = await readFileText(sandbox.project, ".mcp.json");
  expect(before).toContain("team");

  await writeFiles(sandbox.project, {
    ".agents/agents.local.toml": '[mcp.db]\ncommand = "team"\n',
    ".agents/agents.toml": 'agents = ["claude-code"]\n',
  });

  const noClaude = await getPathWithoutClaude(sandbox);

  for (const args of [["sync", "--dry-run"], ["sync"], ["mcp", "install"]]) {
    // oxlint-disable-next-line no-await-in-loop
    const run = await runWithReport(sandbox, args, noClaude);
    expect(run.code).toBe(1);
    expect(run.errors).toEqual([expect.stringContaining("The `claude` command is not on PATH")]);
    expect(run.changes).toEqual(
      args.includes("--dry-run") ? [{ op: "remove", name: "db", harnesses: ["claude-code"] }] : []
    );
    // oxlint-disable-next-line no-await-in-loop
    expect(await readFileText(sandbox.project, ".mcp.json")).toBe(before);
  }

  // With the command available, the handoff goes through.
  await expectSuccess(sandbox.agents(["sync"], await stubClaude(sandbox)));
  expect(await readLocalServers(sandbox)).toEqual({ db: "team" });
  expect(await readFileText(sandbox.project, ".mcp.json")).not.toContain("team");
});

test("a local write into a nested repository that does not ignore it is refused", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');
  // The checkout ignores both directories, but each one is a repository that publishes its files.
  await writeFiles(sandbox.project, { ".gitignore": "/.codex/\n/.agents/skills/\n" });
  await git(sandbox.project, ["add", ".gitignore"]);
  await git(sandbox.project, ["commit", "--quiet", "-m", "Ignore nested repositories"]);
  const codex = path.join(sandbox.project, ".codex");
  const skills = path.join(sandbox.project, ".agents/skills");

  for (const dir of [codex, skills]) {
    // oxlint-disable-next-line no-await-in-loop
    await mkdir(dir, { recursive: true });
    // oxlint-disable-next-line no-await-in-loop
    await git(dir, ["init", "--quiet"]);
  }

  const server = await sandbox.agents(["mcp", "add", "-l", "db", "--", "db"]);
  expect(server.code).toBe(1);
  expect(server.stderr).toContain("Git does not ignore");
  expect(server.stderr).toContain(codex);

  const skill = await sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]);
  expect(skill.code).toBe(1);
  expect(skill.stderr).toContain("Git does not ignore it there");

  expect(await getPublishable(sandbox, codex)).toEqual([]);
  expect(await getPublishable(sandbox, skills)).toEqual([]);
  await expect(lstat(path.join(sandbox.project, ".agents/agents.local.toml"))).rejects.toThrow();
});

test("concurrent local adds of distinct names in one project keep every entry", async () => {
  const sandbox = await createCheckout('agents = ["codex"]\n');
  await ignoreCodex(sandbox);

  const results = await Promise.all([
    sandbox.agents(["mcp", "add", "-l", "db-one", "--", "one"]),
    sandbox.agents(["mcp", "add", "-l", "db-two", "--", "two"]),
    sandbox.agents(["skills", "add", "./vendor/alpha", "-l"]),
    sandbox.agents(["skills", "add", "./vendor/beta", "-l"]),
  ]);

  expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
  const manifest = await readFileText(sandbox.project, ".agents/agents.local.toml");

  for (const name of ["db-one", "db-two", "alpha", "beta"]) {
    expect(manifest).toContain(name);
  }

  const lock: AgentsLock = JSON.parse(
    await readFileText(sandbox.project, ".agents/agents.local.lock")
  );
  expect(Object.keys(lock.mcp).toSorted()).toEqual(["db-one", "db-two"]);
  expect(lock.skills.toSorted()).toEqual(["alpha", "beta"]);
  const config = await readFileText(sandbox.project, ".codex/config.toml");
  expect(config).toContain("db-one");
  expect(config).toContain("db-two");
  expect(await getPublishable(sandbox)).toEqual([]);
});

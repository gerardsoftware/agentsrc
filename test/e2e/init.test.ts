import { beforeAll, expect, test } from "bun:test";
import { lstat, mkdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";

import { buildCli, cliInvocation, createSandbox } from "#test/support/cli.ts";
import { readFileText, snapshotFiles, writeFiles } from "#test/support/temp.ts";
import { driveTerminal } from "#test/support/terminal.ts";
import { parseToml } from "#util/toml-edit.ts";

beforeAll(buildCli);

const Skill = "---\nname: style\ndescription: Local style\n---\nUse clear names.\n";

test.skipIf(process.platform === "win32")(
  "cancelling init reports the interruption without creating a manifest",
  async () => {
    const sandbox = await createSandbox();
    const result = await driveTerminal({
      ...(await cliInvocation(sandbox.home, sandbox.project, ["init"])),
      answers: [["Which harnesses should this manifest target?", "\u0003"]],
    });

    expect(result.code, result.output).toBe(130);
    expect(result.output).toContain("Prompt was cancelled.");
    expect(await Bun.file(path.join(sandbox.project, ".agents/agents.toml")).exists()).toBe(false);
  }
);

test("project init detects only project harnesses and imports only selected entries", async () => {
  const sandbox = await createSandbox([".codex"]);
  await writeFiles(sandbox.home, {
    ".codex/config.toml": '[mcp_servers.global]\ncommand = "global-db"\n',
    ".agents/skills/global/SKILL.md": Skill,
  });
  await writeFiles(sandbox.project, {
    ".mcp.json": '{"mcpServers":{"db":{"command":"local-db"},"skip":{"command":"skip"}}}',
    ".claude/skills/style/SKILL.md": Skill,
  });
  const result = await sandbox.agents(["init", "--skill", "style", "--mcp", "db"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Run arc sync to apply the selected imports");
  const text = await readFileText(sandbox.project, ".agents/agents.toml");
  const manifest = parseToml(text, "init");
  expect(manifest.agents).toEqual(["claude-code"]);
  expect(text).toContain("local-db");
  expect(text).toContain("style");
  expect(text).not.toContain("global-db");
  expect(text).not.toContain("skip");
  expect(await readFileText(sandbox.project, ".claude/skills/style/SKILL.md")).toBe(Skill);
  await expect(lstat(path.join(sandbox.home, ".agents/agents.toml"))).rejects.toThrow();
});

test("sync uses an imported project skill in place and leaves its source on removal", async () => {
  const sandbox = await createSandbox();
  const source = ".agents/skills/style/SKILL.md";
  const metadata = ".agents/skills/style/metadata.json";
  const target = ".claude/skills/style/SKILL.md";
  await writeFiles(sandbox.project, { [source]: Skill, [metadata]: '{"author":"local"}' });

  const init = await sandbox.agents(["init", "-a", "claude-code,codex", "--skill", "style"]);
  expect(init.code).toBe(0);

  const before = await snapshotFiles(sandbox.project);
  const preview = await sandbox.agents(["sync", "--dry-run"]);
  expect(preview.code).toBe(0);
  expect(await snapshotFiles(sandbox.project)).toEqual(before);

  const sync = await sandbox.agents(["sync"]);
  expect(sync.code).toBe(0);
  expect(await readFileText(sandbox.project, target)).toBe(Skill);
  expect(await readFileText(sandbox.project, metadata)).toBe('{"author":"local"}');

  const edited = `${Skill}Keep examples short.\n`;
  await writeFiles(sandbox.project, { [source]: edited });
  const refreshed = await sandbox.agents(["sync"]);
  expect(refreshed.code).toBe(0);
  expect(await readFileText(sandbox.project, target)).toBe(edited);

  const frozen = await sandbox.agents(["sync", "--frozen-lockfile"]);
  expect(frozen.code).toBe(0);

  await writeFiles(sandbox.project, {
    ".agents/agents.toml": 'agents = ["claude-code"]\n[skills]\nstyle = "../vendor/style"\n',
    "vendor/style/SKILL.md": Skill,
  });
  const replacement = await sandbox.agents(["sync"]);
  expect(replacement.code).toBe(1);
  expect(replacement.stderr).toContain("Use --force to replace it");

  const removed = await sandbox.agents(["skills", "remove", "style"]);
  expect(removed.code).toBe(0);
  expect(await readFileText(sandbox.project, source)).toBe(edited);
  expect(await readFileText(sandbox.project, metadata)).toBe('{"author":"local"}');
  await expect(lstat(path.join(sandbox.project, target))).rejects.toThrow();
});

test.each([
  ["project links", false, false],
  ["global links", true, false],
  ["global copies", true, true],
] as const)(
  "sync uses the existing harness skill as the source for %s",
  async (_mode, global, copy) => {
    const sandbox = await createSandbox();
    const root = global ? sandbox.home : sandbox.project;
    const scope = global ? ["--global"] : [];
    const source = ".claude/skills/style";
    const shared = ".agents/skills/style";
    const targets = global ? [shared, ".gemini/config/skills/style"] : [shared];
    const agents = global ? '"claude-code", "codex", "antigravity"' : '"claude-code", "codex"';
    await writeFiles(root, {
      ".agents/agents.toml": `agents = [${agents}]\n[skills.style]\nsource = "../${source}"\ncopy = ${copy}\n`,
      [`${source}/SKILL.md`]: Skill,
      [`${source}/metadata.json`]: '{"author":"local"}',
    });

    const sync = await sandbox.agents(["sync", ...scope]);
    expect(sync.code).toBe(0);

    const sourceDir = path.join(root, source);
    await Promise.all(
      targets.map(async (target) => {
        expect(await readFileText(root, `${target}/SKILL.md`)).toBe(Skill);
        const absolute = path.join(root, target);

        if (copy) {
          const installed = await lstat(absolute);
          expect(installed.isSymbolicLink()).toBe(false);
        } else if (process.platform === "win32") {
          expect(await realpath(absolute)).toBe(await realpath(sourceDir));
        } else {
          const link = await readlink(absolute);
          expect(path.resolve(path.dirname(absolute), link)).toBe(sourceDir);
        }
      })
    );

    const edited = `${Skill}Keep examples short.\n`;
    await writeFiles(root, { [`${source}/SKILL.md`]: edited });
    const forced = await sandbox.agents(["sync", ...scope, "--force"]);
    expect(forced.code).toBe(0);

    const frozen = await sandbox.agents(["sync", ...scope, "--frozen-lockfile"]);
    expect(frozen.code).toBe(0);

    const removed = await sandbox.agents(["skills", "remove", ...scope, "style"]);
    expect(removed.code).toBe(0);
    expect(await readFileText(root, `${source}/SKILL.md`)).toBe(edited);
    expect(await readFileText(root, `${source}/metadata.json`)).toBe('{"author":"local"}');

    await Promise.all(
      targets.map((target) => expect(lstat(path.join(root, target))).rejects.toThrow())
    );
  }
);

test.each([
  ["plain", []],
  ["forced", ["--force"]],
] as const)(
  "%s sync preserves a source reached through a directory alias",
  async (_mode, flags) => {
    const sandbox = await createSandbox();
    const metadata = ".agents/skills/style/metadata.json";
    await writeFiles(sandbox.project, {
      ".agents/agents.toml": 'agents = ["claude-code"]\n[skills]\nstyle = "../alias/style"\n',
      ".agents/skills/style/SKILL.md": Skill,
      [metadata]: '{"author":"local"}',
    });
    await symlink(
      path.join(sandbox.project, ".agents/skills"),
      path.join(sandbox.project, "alias"),
      "junction"
    );

    const sync = await sandbox.agents(["sync", ...flags]);
    expect(sync.code).toBe(0);
    expect(await readFileText(sandbox.project, ".claude/skills/style/SKILL.md")).toBe(Skill);
    expect(await readFileText(sandbox.project, metadata)).toBe('{"author":"local"}');

    await rm(path.join(sandbox.project, "alias"), { recursive: true });
    expect(await readFileText(sandbox.project, ".claude/skills/style/SKILL.md")).toBe(Skill);

    const removed = await sandbox.agents(["skills", "remove", "style"]);
    expect(removed.code).toBe(0);
    expect(await readFileText(sandbox.project, ".agents/skills/style/SKILL.md")).toBe(Skill);
    expect(await readFileText(sandbox.project, metadata)).toBe('{"author":"local"}');
  }
);

test.each([
  ["relinks", '"antigravity"', false, false],
  ["removes", '"codex"', true, false],
  ["relinks after force replaces the old source", '"claude-code", "antigravity"', false, true],
] as const)(
  "changing a global skill source %s previously generated installations",
  async (_action, agents, copy, force) => {
    const sandbox = await createSandbox();
    const manifest = ".agents/agents.toml";
    const source = ".claude/skills/style/SKILL.md";
    const target = ".gemini/config/skills/style/SKILL.md";
    const replacement = copy ? `${Skill}New source.\n` : Skill;
    await writeFiles(sandbox.home, {
      [manifest]:
        'agents = ["claude-code", "antigravity"]\n[skills.style]\n' +
        `source = "../.claude/skills/style"\ncopy = ${copy}\n`,
      [source]: Skill,
      "vendor/style/SKILL.md": replacement,
    });

    const initial = await sandbox.agents(["sync", "-g"]);
    expect(initial.code).toBe(0);
    expect(await readFileText(sandbox.home, target)).toBe(Skill);

    await writeFiles(sandbox.home, {
      [manifest]: `agents = [${agents}]\n[skills]\nstyle = "../vendor/style"\n`,
    });

    const limitedFlags = force ? ["-a", "claude-code", "--force"] : ["-a", "codex"];
    const limited = await sandbox.agents(["sync", "-g", ...limitedFlags]);
    expect(limited.code).toBe(0);
    expect(await readFileText(sandbox.home, target)).toBe(Skill);

    const changed = await sandbox.agents(["sync", "-g"]);
    expect(changed.code).toBe(0);
    expect(await readFileText(sandbox.home, source)).toBe(Skill);
    expect(await readFileText(sandbox.home, ".agents/skills/style/SKILL.md")).toBe(replacement);

    if (copy) {
      await expect(lstat(path.join(sandbox.home, target))).rejects.toThrow();
    } else {
      expect(await realpath(path.join(sandbox.home, target))).toBe(
        await realpath(path.join(sandbox.home, ".agents/skills/style/SKILL.md"))
      );
    }
  }
);

test.each([
  ["partial force", false],
  ["removal after deleting the source link", true],
] as const)(
  "%s preserves the untouched original behind a source link",
  async (_case, deleteLink) => {
    const sandbox = await createSandbox();
    const { home } = sandbox;
    const manifest = ".agents/agents.toml";
    const original = ".gemini/config/skills/style";
    const alias = ".claude/skills/style";
    const edited = `${Skill}Local edits.\n`;
    const both = '"claude-code", "antigravity"';
    await writeFiles(home, {
      [manifest]:
        'agents = ["antigravity"]\n[skills.style]\nsource = "../vendor/style"\ncopy = true\n',
      "vendor/style/SKILL.md": Skill,
    });

    const initial = await sandbox.agents(["sync", "-g"]);
    expect(initial.code).toBe(0);

    await mkdir(path.join(home, ".claude/skills"), { recursive: true });
    await symlink(path.join(home, original), path.join(home, alias), "junction");
    await writeFiles(home, {
      [manifest]: `agents = [${both}]\n[skills]\nstyle = "../${alias}"\n`,
      [`${original}/SKILL.md`]: edited,
    });

    const promoted = await sandbox.agents(["sync", "-g"]);
    expect(promoted.code).toBe(0);

    if (deleteLink) {
      await rm(path.join(home, alias), { recursive: true });
      const removed = await sandbox.agents(["skills", "remove", "-g", "style"]);
      expect(removed.code).toBe(0);
      expect(await readFileText(home, `${original}/SKILL.md`)).toBe(edited);

      return;
    }

    await writeFiles(home, {
      [manifest]: `agents = [${both}]\n[skills]\nstyle = "../vendor/style"\n`,
    });

    const limited = await sandbox.agents(["sync", "-g", "-a", "claude-code", "--force"]);
    expect(limited.code).toBe(0);
    expect(await readFileText(home, `${alias}/SKILL.md`)).toBe(Skill);
    expect(await readFileText(home, `${original}/SKILL.md`)).toBe(edited);

    const sync = await sandbox.agents(["sync", "-g"]);
    expect(sync.code).toBe(1);
    expect(sync.stderr).toContain("Use --force to replace it");

    await writeFiles(home, {
      [manifest]: 'agents = ["claude-code"]\n[skills]\nstyle = "../vendor/style"\n',
    });

    const dropped = await sandbox.agents(["sync", "-g"]);
    expect(dropped.code).toBe(0);
    const removed = await sandbox.agents(["skills", "remove", "-g", "style"]);
    expect(removed.code).toBe(0);
    expect(await readFileText(home, `${original}/SKILL.md`)).toBe(edited);
  }
);

test("updating an unchanged in-place skill leaves its shared copy intact", async () => {
  const sandbox = await createSandbox();
  const shared = ".agents/skills/style";
  await writeFiles(sandbox.project, {
    ".agents/agents.toml":
      'agents = ["claude-code"]\n[skills.style]\nsource = "../.claude/skills/style"\ncopy = true\n',
    ".claude/skills/style/SKILL.md": Skill,
  });

  const initial = await sandbox.agents(["sync"]);
  expect(initial.code).toBe(0);

  const emptyDir = path.join(sandbox.project, shared, "empty");
  await mkdir(emptyDir);

  const preview = await sandbox.agents(["skills", "update", "style", "--dry-run", "--json"]);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout).changes).toEqual([]);

  const update = await sandbox.agents(["skills", "update", "style", "--json"]);
  expect(update.code).toBe(0);
  expect(JSON.parse(update.stdout).changes).toEqual([]);
  expect(await lstat(emptyDir)).toBeDefined();

  await rm(path.join(sandbox.project, shared), { recursive: true });
  const repair = await sandbox.agents(["skills", "update", "style", "--json"]);
  expect(repair.code).toBe(0);

  const { changes } = JSON.parse(repair.stdout);
  expect(changes).toMatchObject([{ op: "change", name: "style", targets: [expect.any(String)] }]);

  const reportedPath: string = changes[0].targets[0];
  expect(await realpath(reportedPath)).toBe(await realpath(path.join(sandbox.project, shared)));
  expect(await readFileText(sandbox.project, `${shared}/SKILL.md`)).toBe(Skill);
});

test("full sync links directly to an in-place source after a limited transition", async () => {
  const sandbox = await createSandbox();
  const { home } = sandbox;
  const manifest = ".agents/agents.toml";
  const source = ".claude/skills/style";
  const target = path.join(home, ".gemini/config/skills/style");
  const agents = 'agents = ["antigravity", "codex"]\n[skills]\n';
  await writeFiles(home, {
    [manifest]: `${agents}style = "../vendor/style"\n`,
    "vendor/style/SKILL.md": Skill,
  });

  const initial = await sandbox.agents(["sync", "-g"]);
  expect(initial.code).toBe(0);

  await writeFiles(home, {
    [manifest]: `${agents}style = "../${source}"\n`,
    [`${source}/SKILL.md`]: Skill,
  });

  const limited = await sandbox.agents(["sync", "-g", "-a", "codex"]);
  expect(limited.code).toBe(0);
  const oldLink = await readlink(target);
  expect(path.toNamespacedPath(path.resolve(path.dirname(target), oldLink))).toBe(
    path.toNamespacedPath(path.join(home, ".agents/skills/style"))
  );

  const sync = await sandbox.agents(["sync", "-g"]);
  expect(sync.code).toBe(0);
  const newLink = await readlink(target);
  expect(path.toNamespacedPath(path.resolve(path.dirname(target), newLink))).toBe(
    path.toNamespacedPath(path.join(home, source))
  );
});

test("global init reads global MCP and skills without importing project files", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.home, {
    ".claude.json":
      '{"mcpServers":{"remote":{"type":"http","url":"https://example.test/mcp","headers":{"Authorization":"Bearer ${TOKEN}"}}}}',
    ".claude/skills/style/SKILL.md": Skill,
  });
  await writeFiles(sandbox.project, {
    ".codex/config.toml": '[mcp_servers.project]\ncommand = "project-db"\n',
  });
  const result = await sandbox.agents(["init", "-g", "--skill", "*", "--mcp", "*"]);
  expect(result.code).toBe(0);
  const manifest = await readFileText(sandbox.home, ".agents/agents.toml");
  expect(manifest).toContain("https://example.test/mcp");
  expect(manifest).toContain("${TOKEN}");
  expect(manifest).toContain("style");
  expect(manifest).not.toContain("project-db");
  await expect(lstat(path.join(sandbox.project, ".agents/agents.toml"))).rejects.toThrow();
});

test("init preserves Codex and OpenCode environment references without evaluating secrets", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".codex/config.toml":
      '[mcp_servers.db]\ncommand = "db"\nenv_vars = ["TOKEN"]\n[mcp_servers.web]\nurl = "https://example.test"\nbearer_token_env_var = "API_KEY"\n',
    "opencode.json":
      '{"mcp":{"servers":{"service":{"type":"local","command":["service","--mode","test"],"environment":{"AUTH":"{env:AUTH}"}}}}}',
  });

  const result = await sandbox.agents(["init", "--mcp", "*"], {
    TOKEN: "must-not-leak",
    API_KEY: "must-not-leak",
    AUTH: "must-not-leak",
  });

  expect(result.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(manifest).toContain("${TOKEN}");
  expect(manifest).toContain("${API_KEY}");
  expect(manifest).toContain("${AUTH}");
  expect(manifest).not.toContain("must-not-leak");
});

test("init yes creates an empty manifest without silently importing and never overwrites one", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".mcp.json": '{"mcpServers":{"db":{"command":"db"}}}' });
  const first = await sandbox.agents(["init", "--yes"]);
  expect(first.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(manifest).not.toContain("[mcp.db]");
  const again = await sandbox.agents(["init", "--mcp", "*"]);
  expect(again.code).toBe(2);
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(manifest);
});

test("init list and dry-run write no manifest; unknown imports and conflicting names fail", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".mcp.json": '{"mcpServers":{"db":{"command":"one"}}}',
    ".codex/config.toml": '[mcp_servers.db]\ncommand = "two"\n',
  });
  const listed = await sandbox.agents(["init", "--list"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain("claude-code:db");
  expect(listed.stdout).toContain("codex:db");
  const missing = await sandbox.agents(["init", "--mcp", "unknown"]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("Run arc init --list");
  const conflict = await sandbox.agents(["init", "--mcp", "*"]);
  expect(conflict.code).toBe(2);
  const dry = await sandbox.agents(["init", "--mcp", "codex:db", "--dry-run"]);
  expect(dry.code).toBe(0);
  await expect(lstat(path.join(sandbox.project, ".agents/agents.toml"))).rejects.toThrow();
});

test("init recovers shared skill sources and refs from the skills.sh lock", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".agents/skills/style/SKILL.md": Skill,
    "skills-lock.json": JSON.stringify({
      version: 2,
      skills: {
        style: {
          source: "owner/repo",
          sourceType: "github",
          ref: "v1",
          skillPath: "skills/style/SKILL.md",
          computedHash: "hash",
        },
      },
    }),
  });
  const result = await sandbox.agents(["init", "--skill", "style"]);
  expect(result.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(manifest).toContain("owner/repo");
  expect(manifest).toContain("v1");
  expect(manifest).toContain("skills/style");
});

test("equal MCP imports merge harness targets while unsupported configs are skipped", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".mcp.json":
      '{"mcpServers":{"db":{"command":"db"},"disabled":{"command":"other","disabled":true}}}',
    ".codex/config.toml": '[mcp_servers.db]\ncommand = "db"\n',
    "opencode.json": '{"mcp":{"servers":{"db":{"type":"local","command":["db"]}}}}',
  });
  const result = await sandbox.agents(["init", "--mcp", "*"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Skipping claude-code:disabled");
  const manifest = parseToml(await readFileText(sandbox.project, ".agents/agents.toml"), "init");
  expect(manifest.mcp).toEqual({
    db: { command: "db", agents: ["claude-code", "codex", "opencode"] },
  });
});

test("importing Codex literals keeps literal interpolation distinct from references", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".codex/config.toml":
      '[mcp_servers.db]\ncommand = "db"\nargs = ["${LITERAL}"]\nenv = { LITERAL = "${LITERAL}" }\n',
  });
  const result = await sandbox.agents(["init", "--mcp", "*"]);
  expect(result.code).toBe(0);
  const text = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(parseToml(text, "manifest").mcp).toMatchObject({
    db: { args: ["$${LITERAL}"], env: { LITERAL: "$${LITERAL}" } },
  });
  const sync = await sandbox.agents(["sync", "--force"]);
  expect(sync.code).toBe(0);
  const config = await readFileText(sandbox.project, ".codex/config.toml");
  expect(parseToml(config, "Codex").mcp_servers).toEqual({
    db: { command: "db", args: ["${LITERAL}"], env: { LITERAL: "${LITERAL}" } },
  });
});

test.each([
  ["project create", false, "create"],
  ["project list", false, "list"],
  ["project dry-run", false, "dry-run"],
  ["global create", true, "create"],
  ["global list", true, "list"],
  ["global dry-run", true, "dry-run"],
] as const)("%s init preserves all existing files in both scopes", async (_scope, global, mode) => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.home, {
    ".claude.json": '{"mcpServers":{"db":{"command":"global-db"}}}',
    ".codex/config.toml": '[mcp_servers.db]\ncommand = "codex-db"\n',
    ".config/opencode/opencode.json":
      '{"mcp":{"servers":{"db":{"type":"local","command":["global-db"]}}}}',
    ".agents/skills/style/SKILL.md": Skill,
    ".agents/.skill-lock.json": '{"version":3,"skills":{}}',
  });
  await writeFiles(sandbox.project, {
    ".mcp.json": '{"mcpServers":{"db":{"command":"project-db"}}}',
    ".codex/config.toml": '[mcp_servers.db]\ncommand = "codex-db"\n',
    "opencode.json": '{"mcp":{"servers":{"db":{"type":"local","command":["project-db"]}}}}',
    ".claude/skills/style/SKILL.md": Skill,
    "skills-lock.json": '{"version":2,"skills":{}}',
  });
  const before = await snapshotFiles(sandbox.home);

  const args = [
    "init",
    ...(global ? ["-g"] : []),
    ...(mode === "list" ? ["--list"] : ["--mcp", "claude-code:db", "--skill", "style"]),
    ...(mode === "dry-run" ? ["--dry-run"] : []),
  ];

  const result = await sandbox.agents(args);
  expect(result.code).toBe(0);
  const after = await snapshotFiles(sandbox.home);
  const manifest = path.join(global ? "" : "project", ".agents/agents.toml");

  if (mode === "create") {
    expect(after[manifest]).toBeDefined();
  }

  expect(
    Object.fromEntries(
      Object.entries(after).filter(([name]) => mode !== "create" || name !== manifest)
    )
  ).toEqual(before);
});

test("init JSON previews and creates imports for the explicit target agent", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".claude/skills/style/SKILL.md": Skill,
    ".mcp.json": '{"mcpServers":{"db":{"command":"local-db"}}}',
  });
  const before = await snapshotFiles(sandbox.project);
  const list = await sandbox.agents(["init", "-l", "--json"]);
  expect(JSON.parse(list.stdout)).toMatchObject({
    skills: ["claude-code:style"],
    mcp: ["claude-code:db"],
  });
  const args = ["init", "-a", "codex", "-s", "style", "--mcp", "db", "--json"];
  const preview = await sandbox.agents([...args, "--dry-run"]);
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
  const created = await sandbox.agents(args);
  expect(JSON.parse(created.stdout)).toMatchObject({
    changes: [{ op: "add", kind: "manifest" }],
    errors: [],
  });
  const text = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(JSON.parse(preview.stdout).changes[0].detail).toBe(text);
  expect(text).toContain('agents = ["codex"]');
  expect(text).not.toContain("claude-code");
  const sync = await sandbox.agents(["sync"]);
  expect(sync.code).toBe(0);
  expect(await readFileText(sandbox.project, ".codex/config.toml")).toContain("local-db");
});

test("missing shared manifest cannot silently uninstall managed entries", async () => {
  const sandbox = await createSandbox();
  const file = ".agents/agents.toml";
  await writeFiles(sandbox.project, {
    [file]: 'agents = ["codex"]\n[skills]\nstyle = "../style"\n[mcp.db]\ncommand = "db"\n',
    "style/SKILL.md": Skill,
  });
  const installed = await sandbox.agents(["install"]);
  expect(installed.code).toBe(0);
  await rm(path.join(sandbox.project, file));
  const before = await snapshotFiles(sandbox.project);
  const sync = await sandbox.agents(["sync", "--json"]);
  expect(sync.code).toBe(1);
  expect(JSON.parse(sync.stdout).errors[0]).toContain("Restore the manifest");
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
  await writeFiles(sandbox.project, { [file]: "" });
  const cleared = await sandbox.agents(["install", "--json"]);
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).changes).toMatchObject([
    { op: "remove", name: "style" },
    { op: "remove", name: "db" },
  ]);
});

test.each([
  ["claude-code,codex", "Codex does not support SSE"],
  ["t3code", "global scope"],
])(
  "init rejects imports incompatible with %s before writing a manifest",
  async (agents, message) => {
    const sandbox = await createSandbox();
    await writeFiles(sandbox.project, {
      ".mcp.json": '{"mcpServers":{"events":{"type":"sse","url":"https://example.test/sse"}}}',
    });
    const before = await snapshotFiles(sandbox.project);
    const args = ["init", "--agent", agents, "--mcp", "*", "--json"];
    const preview = await sandbox.agents([...args, "--dry-run"]);
    const create = await sandbox.agents(args);

    for (const result of [preview, create]) {
      expect(result.code).not.toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        changes: [],
        errors: [expect.stringContaining(message)],
      });
    }

    expect(await snapshotFiles(sandbox.project)).toEqual(before);
  }
);

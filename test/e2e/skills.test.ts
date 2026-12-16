import { beforeAll, expect, test } from "bun:test";
import { lstat, readlink, realpath, rm, utimes } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { addSkills } from "#skills/index.ts";
import { git } from "#test/conformance/source-fixture.ts";
import { buildCli, createSandbox } from "#test/support/cli.ts";
import { readFileText, snapshotFiles, writeFiles } from "#test/support/temp.ts";
import { loadWorkspace } from "#workspace.ts";

beforeAll(buildCli);

const Alpha = "---\nname: alpha\ndescription: Test alpha\n---\nOriginal alpha\n";
const Beta = "---\nname: beta\ndescription: Test beta\n---\nOriginal beta\n";

test("Git installs keep existing content until update and do not add a commit field", async () => {
  const sandbox = await createProject();
  const repo = path.join(sandbox.project, "vendor");
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Original"]);

  const added = await sandbox.agents([
    "skills",
    "add",
    pathToFileURL(repo).href,
    "--skill",
    "alpha",
  ]);

  expect(added.code).toBe(0);
  expect(
    JSON.parse(await readFileText(sandbox.project, "skills-lock.json")).skills.alpha.commit
  ).toBeUndefined();
  const lock = await readFileText(sandbox.project, "skills-lock.json");
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": `${Alpha}New commit\n` });
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Updated"]);
  const restored = await sandbox.agents(["skills", "install"]);
  expect(restored.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await readFileText(sandbox.project, "skills-lock.json")).toBe(lock);
  const updated = await sandbox.agents(["skills", "update", "alpha"]);
  expect(updated.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(
    `${Alpha}New commit\n`
  );
});

test("install warns about stale pins and update advances only selected skills with new content", async () => {
  const sandbox = await createProject();
  const repo = path.join(sandbox.project, "vendor");
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Original"]);
  const pin = await git(repo, ["rev-parse", "HEAD"]);
  const source = pathToFileURL(repo).href;
  const manifest = ".agents/agents.toml";

  const original = `agents = ["codex"]
[skills]
alpha = { source = "${source}", ref = "${pin}", path = "alpha" }
beta = { source = "${source}", ref = "${pin}", path = "beta" }
`;

  await writeFiles(sandbox.project, {
    [manifest]: original,
    "vendor/alpha/SKILL.md": `${Alpha}New content\n`,
  });
  await git(repo, ["commit", "-am", "Update alpha"]);
  const latest = await git(repo, ["rev-parse", "HEAD"]);
  const install = await sandbox.agents(["install"]);
  expect(install.code).toBe(0);
  expect(install.stderr).toContain("Outdated skills: alpha.");
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  const unchanged = await sandbox.agents(["skills", "update", "beta", "--json"]);
  expect(JSON.parse(unchanged.stdout).changes).toEqual([]);
  expect(await readFileText(sandbox.project, manifest)).toBe(original);
  const preview = await sandbox.agents(["skills", "update", "--dry-run", "--json"]);
  expect(JSON.parse(preview.stdout).changes).toEqual([expect.objectContaining({ name: "alpha" })]);
  expect(await readFileText(sandbox.project, manifest)).toBe(original);
  // A hook runs with its own Git directory, unrelated to the skill repository.
  await git(sandbox.project, ["init", "--quiet"]);
  await git(sandbox.project, ["commit", "--allow-empty", "-m", "Caller"]);

  const update = await sandbox.agents(["skills", "update"], {
    GIT_DIR: path.join(sandbox.project, ".git"),
  });

  expect(update.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(
    `${Alpha}New content\n`
  );
  const pins = Bun.TOML.parse(await readFileText(sandbox.project, manifest));
  expect(pins).toMatchObject({
    skills: { alpha: { ref: latest, path: "alpha" }, beta: { ref: pin } },
  });
  const lock = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  expect(lock.skills.alpha.ref).toBe(latest);
  const frozen = await sandbox.agents(["skills", "install", "--frozen-lockfile"]);
  expect(frozen.code).toBe(0);
  await rm(repo, { recursive: true });
  const offline = await sandbox.agents(["skills", "install"]);
  expect(offline.code).toBe(0);
  expect(offline.stderr).toContain("Could not check for updates");
  expect(offline.stderr).not.toContain("up to date");
});

test("removing inherited skills disables every name without changing the parent manifest", async () => {
  const sandbox = await createProject();
  const parent = '[skills]\nalpha = "./vendor/alpha"\nbeta = "./vendor/beta"\n';
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": 'extends = ["../team.toml"]\nagents = ["claude-code"]\n',
    "team.toml": parent,
  });
  const installed = await sandbox.agents(["skills", "install"]);
  expect(installed.code).toBe(0);
  const removed = await sandbox.agents(["skills", "remove", "alpha", "beta"]);
  expect(removed.code).toBe(0);
  expect(await readFileText(sandbox.project, "team.toml")).toBe(parent);
  const own = await readFileText(sandbox.project, ".agents/agents.toml");
  expect(own).toContain("alpha = false");
  expect(own).toContain("beta = false");
  const rows = await sandbox.agents(["skills", "list", "--json"]);
  expect(JSON.parse(rows.stdout)).toEqual([]);
});

async function createProject() {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": 'agents = ["claude-code", "codex"]\n',
    // Cloning must preserve the fixture bytes even when the machine enables core.autocrlf.
    "vendor/.gitattributes": "* -text\n",
    "vendor/alpha/SKILL.md": Alpha,
    "vendor/beta/SKILL.md": Beta,
  });

  return sandbox;
}

test("sync records both domains in the lock and links installed skills", async () => {
  const sandbox = await createProject();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml":
      'agents = ["claude-code", "codex"]\n[skills]\nalpha = "../vendor/alpha"\n[mcp.db]\ncommand = "db"\n',
  });

  const result = await sandbox.agents(["sync"]);
  expect(result.code).toBe(0);
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(lock.skills).toEqual(["alpha"]);
  expect(lock.mcp.db).toBeDefined();
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  const link = path.join(sandbox.project, ".claude/skills/alpha");
  expect(await realpath(link)).toBe(
    await realpath(path.join(sandbox.project, ".agents/skills/alpha"))
  );

  if (process.platform !== "win32") {
    expect(await readlink(link)).toBe("../../.agents/skills/alpha");
  }

  const result1 = await sandbox.agents(["sync", "--frozen-lockfile"]);

  expect(result1.code).toBe(0);
});

test("a current sync preserves both lockfiles and still reports outdated skills", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": `${Alpha}New content\n` });

  const files = [".agents/agents.lock", "skills-lock.json"].map((file) =>
    path.join(sandbox.project, file)
  );

  const original = new Date("2020-01-01T00:00:00Z");
  await Promise.all(files.map((file) => utimes(file, original, original)));

  const result = await sandbox.agents(["sync"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Outdated skills: alpha.");
  const locks = await Promise.all(files.map((file) => lstat(file)));
  expect(locks.map((lock) => lock.mtime)).toEqual([original, original]);
});

test("--no-update skips upstream checks but repairs missing agent links outside CI", async () => {
  const sandbox = await createProject();
  let requests = 0;
  let content = Alpha;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests += 1;
      return new Response(content);
    },
  });

  try {
    const url = `http://localhost:${server.port}/SKILL.md`;
    const added = await sandbox.agents(["skills", "add", url]);
    expect(added.code).toBe(0);
    expect(requests).toBeGreaterThan(0);
    requests = 0;
    content = `${Alpha}New content\n`;
    const link = path.join(sandbox.project, ".claude/skills/alpha");
    await rm(link, { recursive: true });

    const result = await sandbox.agents(["sync", "--no-update", "--no-ci"]);
    expect(result.code).toBe(0);
    expect(requests).toBe(0);
    expect(result.stderr).not.toContain("Outdated skills");
    expect(await readFileText(link, "SKILL.md")).toBe(Alpha);
  } finally {
    await server.stop(true);
  }
});

test("--no-ci skips even manifest validation on CI through the install alias", async () => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".agents/agents.toml": 'agents = "codex"\n' });
  const result = await sandbox.agents(["install", "--no-ci"], { CI: "true" });
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Skipping sync");
});

test.each([
  { value: "0", code: 0, message: "Skipping sync" },
  { value: "FaLsE", code: 0, message: "Skipping sync" },
  { value: "No", code: 0, message: "Skipping sync" },
  { value: "1", code: 2, message: "Invalid manifest" },
  { value: "TrUe", code: 2, message: "Invalid manifest" },
  { value: "YeS", code: 2, message: "Invalid manifest" },
])("sync with AGENTS_SYNC=$value exits with code $code", async ({ value, code, message }) => {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".agents/agents.toml": 'agents = "claude-code"\n' });

  const result = await sandbox.agents(["sync"], { AGENTS_SYNC: value, CI: "true" });
  expect(result.code).toBe(code);
  expect(result.stderr).toContain(message);
});

test("adding several skills then removing them keeps every manifest edit", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor", "--skill", "*"]);
  expect(added.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(Beta);

  const removed = await sandbox.agents(["skills", "remove", "alpha", "beta"]);
  expect(removed.code).toBe(0);
  const rows = await sandbox.agents(["skills", "list", "--json"]);
  expect(JSON.parse(rows.stdout)).toEqual([]);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).skills).toEqual([]);
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toThrow();
  await expect(lstat(path.join(sandbox.project, ".agents/skills/beta"))).rejects.toThrow();
});

test("adding several skills skips an existing manifest entry and installs the rest", async () => {
  const sandbox = await createProject();
  await writeFiles(sandbox.project, { "old-alpha/SKILL.md": Alpha });
  const added = await sandbox.agents(["skills", "add", "./old-alpha"]);
  expect(added.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  const lock = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  const edited = `${Alpha}Local edit\n`;
  await writeFiles(sandbox.project, { ".agents/skills/alpha/SKILL.md": edited });
  await rm(path.join(sandbox.project, "old-alpha"), { recursive: true });

  const batch = await sandbox.agents(["skills", "add", "./vendor", "--skill", "*"]);
  expect(batch).toMatchObject({ code: 0, stderr: expect.stringContaining("Skipped alpha") });
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toContain(manifest.trimEnd());
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(edited);
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(Beta);
  const nextLock = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  expect(nextLock.skills.alpha).toEqual(lock.skills.alpha);
});

test("adding from a stale workspace preserves a skill added by another run", async () => {
  const sandbox = await createProject();

  const workspace = await loadWorkspace(
    { agents: undefined, dryRun: false, frozen: false, global: false, yes: true },
    sandbox.project
  );

  const concurrent = `${Alpha}Added by another run\n`;
  await writeFiles(sandbox.project, { "concurrent/SKILL.md": concurrent });
  const added = await sandbox.agents(["skills", "add", "./concurrent"]);
  expect(added.code).toBe(0);
  const before = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));

  await addSkills(workspace, path.join(sandbox.project, "vendor"), {
    copy: false,
    force: false,
    list: false,
    rename: undefined,
    skills: ["*"],
  });

  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(lock.skills).toEqual(["alpha", "beta"]);
  const manifest = Bun.TOML.parse(await readFileText(sandbox.project, ".agents/agents.toml"));
  expect(manifest).toMatchObject({ skills: { alpha: "../concurrent", beta: "../vendor" } });
  const after = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  expect(after.skills.alpha).toEqual(before.skills.alpha);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(concurrent);
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(Beta);
});

test("adding skips source validation for a skill kept in the manifest", async () => {
  const sandbox = await createProject();
  await writeFiles(sandbox.project, {
    ".agents/agents.toml":
      'agents = ["codex"]\n[skills]\nalpha = { source = "../vendor", path = "../missing" }\n',
  });

  const batch = await sandbox.agents(["skills", "add", "./vendor", "--skill", "*", "--yes"]);
  expect(batch).toMatchObject({ code: 0, stderr: expect.stringContaining("Skipped alpha") });
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(Beta);
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(lock.skills).toEqual(["beta"]);
});

test("adding only existing skills is a no-op unless forced", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);
  const replacement = `${Alpha}Replacement\n`;
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": replacement });
  const before = await snapshotFiles(sandbox.project);
  const args = ["skills", "add", "./vendor", "--skill", "alpha"];

  const repeated = await sandbox.agents(args);
  expect(repeated).toMatchObject({ code: 0, stderr: expect.stringContaining("Skipped alpha") });
  const preview = await sandbox.agents([...args, "--dry-run"]);
  expect(preview).toMatchObject({ code: 0, stderr: expect.stringContaining("Dry run") });
  expect(await snapshotFiles(sandbox.project)).toEqual(before);

  const forced = await sandbox.agents([...args, "--force"]);
  expect(forced.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(replacement);
});

test("modified skills fail frozen install, normal install restores, and update refreshes the source", async () => {
  const sandbox = await createProject();
  const result2 = await sandbox.agents(["skills", "add", "./vendor/alpha"]);

  expect(result2.code).toBe(0);
  await writeFiles(sandbox.project, { ".agents/skills/alpha/SKILL.md": `${Alpha}Edited\n` });
  const frozen = await sandbox.agents(["skills", "install", "--frozen-lockfile"]);
  expect(frozen.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toContain("Edited");
  const result3 = await sandbox.agents(["skills", "install"]);

  expect(result3.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": `${Alpha}Upstream\n` });
  const result4 = await sandbox.agents(["skills", "update", "alpha"]);

  expect(result4.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toContain(
    "Upstream"
  );
});

test("a normal install restores a missing skill from its locked source", async () => {
  const sandbox = await createProject();
  const result5 = await sandbox.agents(["skills", "add", "./vendor/alpha"]);

  expect(result5.code).toBe(0);
  const lock = await readFileText(sandbox.project, "skills-lock.json");
  await rm(path.join(sandbox.project, ".agents/skills/alpha"), { recursive: true });
  const restored = await sandbox.agents(["skills", "install"]);
  expect(restored.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await readFileText(sandbox.project, "skills-lock.json")).toBe(lock);
});

test("an update reports the harness link it repairs, and not the links it only rewrites", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);

  const unchanged = await sandbox.agents(["skills", "update", "alpha"]);
  expect(unchanged.code).toBe(0);
  expect(unchanged.stderr).toContain("1 skill is up to date");

  await rm(path.join(sandbox.project, ".claude/skills/alpha"), { recursive: true });
  const repaired = await sandbox.agents(["skills", "update", "alpha"]);
  expect(repaired.code).toBe(0);
  expect(repaired.stderr).toContain("Relinked 1 Skill");
  expect(repaired.stderr).toContain("Agents: Claude Code");
  expect(repaired.stderr).not.toContain("Codex");
  expect(await readFileText(sandbox.project, ".claude/skills/alpha/SKILL.md")).toBe(Alpha);
});

test("dry run add writes no manifest, installed skill, or lock", async () => {
  const sandbox = await createProject();
  const before = await snapshotFiles(sandbox.project);
  const result = await sandbox.agents(["skills", "add", "./vendor/alpha", "--dry-run"]);

  expect(result.code).toBe(0);
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
  await expect(lstat(path.join(sandbox.project, ".agents/skills/alpha"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("global add writes the shared global lock and installs into the home directory", async () => {
  const sandbox = await createProject();

  const result = await sandbox.agents([
    "skills",
    "add",
    "./vendor/alpha",
    "-g",
    "-a",
    "claude-code",
  ]);

  expect(result.code).toBe(0);
  const lock = JSON.parse(await readFileText(sandbox.home, ".agents/.skill-lock.json"));
  expect(lock.version).toBe(3);
  expect(lock.skills.alpha.sourceType).toBe("local");
  expect(await readFileText(sandbox.home, ".claude/skills/alpha/SKILL.md")).toBe(Alpha);
});

test.each(["canonical", "harness"] as const)(
  "frozen install rejects a missing %s without any writes",
  async (missing) => {
    const sandbox = await createProject();
    await writeFiles(sandbox.project, { ".agents/agents.toml": 'agents = ["claude-code"]\n' });
    const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "--copy"]);
    expect(added.code).toBe(0);
    const dir = missing === "canonical" ? ".agents/skills/alpha" : ".claude/skills/alpha";
    await rm(path.join(sandbox.project, dir), { recursive: true });
    const before = await snapshotFiles(sandbox.home);
    const frozen = await sandbox.agents(["skills", "install", "--frozen-lockfile"]);
    expect(frozen.code).toBe(1);
    expect(await snapshotFiles(sandbox.home)).toEqual(before);
  }
);

test("invalid managed skill names cannot remove files outside the skills directory", async () => {
  const sandbox = await createProject();
  await writeFiles(sandbox.project, {
    ".agents/agents.lock": JSON.stringify({ version: 1, skills: ["../victim"] }),
    ".agents/victim/keep.txt": "Keep me",
  });
  const result = await sandbox.agents(["skills", "install"]);
  expect(result.code).not.toBe(0);
  expect(await readFileText(sandbox.project, ".agents/victim/keep.txt")).toBe("Keep me");
});

test("a declared skill cannot replace an installed untracked skill", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);
  await writeFiles(sandbox.project, {
    ".agents/agents.lock": JSON.stringify({ version: 1, skills: [] }),
    ".agents/agents.toml":
      'agents = ["claude-code"]\n[skills]\nalpha = { source = "../vendor/beta", skill = "beta" }\n',
  });
  const result = await sandbox.agents(["skills", "install"]);
  expect(result.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
});

test("modified harness copies are listed, rejected by frozen install, and restored by install", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha", "--copy"]);
  expect(added.code).toBe(0);
  await writeFiles(sandbox.project, { ".claude/skills/alpha/SKILL.md": `${Alpha}Edited\n` });
  const listed = await sandbox.agents(["skills", "list", "--json"]);
  expect(JSON.parse(listed.stdout)[0].status).toBe("modified");
  const frozen = await sandbox.agents(["skills", "install", "--frozen-lockfile"]);
  expect(frozen.code).toBe(1);
  expect(await readFileText(sandbox.project, ".claude/skills/alpha/SKILL.md")).toContain("Edited");
  const installed = await sandbox.agents(["skills", "install"]);
  expect(installed.code).toBe(0);
  expect(await readFileText(sandbox.project, ".claude/skills/alpha/SKILL.md")).toBe(Alpha);
});

test("an explicit Git SHA ref pins restores without a commit field", async () => {
  const sandbox = await createProject();
  const repo = path.join(sandbox.project, "vendor");
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Original"]);
  const sha = await git(repo, ["rev-parse", "HEAD"]);
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `agents = ["codex"]\n[skills]\nalpha = { source = "${pathToFileURL(repo).href}", ref = "${sha}" }\n`,
  });
  const added = await sandbox.agents(["skills", "install"]);
  expect(added.code).toBe(0);
  const lockText = await readFileText(sandbox.project, "skills-lock.json");
  const lock = JSON.parse(lockText);
  expect(lock.skills.alpha.ref).toBe(sha);
  expect(lock.skills.alpha.commit).toBeUndefined();
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": `${Alpha}New upstream\n` });
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Advance branch"]);
  await rm(path.join(sandbox.project, ".agents/skills/alpha"), { recursive: true });
  const restored = await sandbox.agents(["skills", "install"]);
  expect(restored.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
  expect(await readFileText(sandbox.project, "skills-lock.json")).toBe(lockText);
});

const Skill = "---\nname: foo\ndescription: Test skill\n---\nOriginal\n";

async function createLocalSkillProject(
  manifest = 'agents = ["codex"]\n[skills]\nfoo = "../source"\n'
) {
  const sandbox = await createSandbox();
  await writeFiles(sandbox.project, { ".agents/agents.toml": manifest, "source/SKILL.md": Skill });

  return sandbox;
}

test("foreign harness copies survive cleanup and removal even when their content hash matches", async () => {
  const sandbox = await createLocalSkillProject();
  const installed = await sandbox.agents(["skills", "install"]);
  expect(installed.code).toBe(0);
  await writeFiles(sandbox.project, {
    ".claude/skills/foo/SKILL.md": Skill,
    ".claude/skills/foo/metadata.json": "unique user data",
  });
  const again = await sandbox.agents(["skills", "install"]);
  expect(again.code).toBe(0);
  expect(await readFileText(sandbox.project, ".claude/skills/foo/metadata.json")).toBe(
    "unique user data"
  );
  expect(again.stderr).toContain("unmanaged");
  const removed = await sandbox.agents(["skills", "remove", "foo"]);
  expect(removed.code).toBe(0);
  expect(await readFileText(sandbox.project, ".claude/skills/foo/metadata.json")).toBe(
    "unique user data"
  );
});

test("expanding targets clashes with a foreign folder before writes, and force explicitly replaces it", async () => {
  const sandbox = await createLocalSkillProject();
  const initial = await sandbox.agents(["skills", "install"]);
  expect(initial.code).toBe(0);
  await writeFiles(sandbox.project, {
    ".claude/skills/foo/SKILL.md": `${Skill}Foreign\n`,
    ".agents/agents.toml": 'agents = ["claude-code", "codex"]\n[skills]\nfoo = "../source"\n',
  });
  const before = await snapshotFiles(sandbox.project);
  const failed = await sandbox.agents(["skills", "install"]);
  expect(failed.code).toBe(1);
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
  const forced = await sandbox.agents(["skills", "install", "--force"]);
  expect(forced.code).toBe(0);
  expect(await readFileText(sandbox.project, ".claude/skills/foo/SKILL.md")).toBe(Skill);
});

test("owned copies remain restorable after editing and removable after dropping a target", async () => {
  const sandbox = await createLocalSkillProject(
    'agents = ["claude-code", "codex"]\n[skills]\nfoo = { source = "../source", copy = true }\n'
  );

  await sandbox.agents(["skills", "install"]);
  await writeFiles(sandbox.project, { ".claude/skills/foo/SKILL.md": `${Skill}Edited\n` });
  const restored = await sandbox.agents(["skills", "install"]);
  expect(restored.code).toBe(0);
  expect(await readFileText(sandbox.project, ".claude/skills/foo/SKILL.md")).toBe(Skill);
  await writeFiles(sandbox.project, {
    ".agents/agents.toml":
      'agents = ["codex"]\n[skills]\nfoo = { source = "../source", copy = true }\n',
  });
  const dropped = await sandbox.agents(["skills", "install"]);
  expect(dropped.code).toBe(0);
  await expect(lstat(path.join(sandbox.project, ".claude/skills/foo"))).rejects.toThrow();
});

test("a dangling managed link is removed when the skill leaves the manifest", async () => {
  const sandbox = await createLocalSkillProject(
    'agents = ["claude-code"]\n[skills]\nfoo = "../source"\n'
  );

  const initial = await sandbox.agents(["skills", "install"]);
  expect(initial.code).toBe(0);
  const link = path.join(sandbox.project, ".claude/skills/foo");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  await rm(path.join(sandbox.project, ".agents/skills/foo"), { recursive: true });
  await expect(realpath(link)).rejects.toMatchObject({ code: "ENOENT" });
  const removed = await sandbox.agents(["skills", "remove", "foo"]);
  expect(removed.code).toBe(0);
  await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
});

test("flag fallback remains installed across repeated runs", async () => {
  const sandbox = await createLocalSkillProject('[skills]\nfoo = "../source"\n');

  for (const _ of [1, 2, 3]) {
    // oxlint-disable-next-line no-await-in-loop
    const result = await sandbox.agents(["skills", "install", "-a", "claude-code"]);
    expect(result.code).toBe(0);
    // oxlint-disable-next-line no-await-in-loop
    expect(await readFileText(sandbox.project, ".claude/skills/foo/SKILL.md")).toBe(Skill);
  }
});

test("failed skill additions and multi-entry duplicate errors leave the manifest byte-identical", async () => {
  const sandbox = await createLocalSkillProject('agents = ["codex"]\n');
  await writeFiles(sandbox.project, { ".agents/skills/foo/SKILL.md": Skill });
  const before = await readFileText(sandbox.project, ".agents/agents.toml");
  const failed = await sandbox.agents(["skills", "add", "./source"]);
  expect(failed.code).toBe(1);
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(before);
  await rm(path.join(sandbox.project, ".agents/skills/foo"), { recursive: true });
  await writeFiles(sandbox.project, {
    "many/bar/SKILL.md": Skill.replaceAll("foo", "bar"),
    "many/foo/SKILL.md": Skill,
    "many/foo-uppercase/SKILL.md": Skill.replace("name: foo", "name: Foo"),
  });
  const duplicate = await sandbox.agents(["skills", "add", "./many", "--skill", "*"]);
  expect(duplicate).toMatchObject({ code: 2, stderr: expect.stringContaining("skills.foo") });
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toBe(before);
});

test("force adopts an untracked skill without changing foreign non-target copies or other lock entries", async () => {
  const sandbox = await createLocalSkillProject();
  await sandbox.agents(["skills", "install"]);
  const skills = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  skills.skills.other = { ...skills.skills.foo, custom: "preserve" };
  await writeFiles(sandbox.project, {
    ".agents/agents.lock": '{"version":1,"skills":[]}',
    "skills-lock.json": JSON.stringify(skills),
    ".claude/skills/foo/SKILL.md": `${Skill}Foreign\n`,
  });
  const forced = await sandbox.agents(["skills", "install", "--force"]);
  expect(forced.code).toBe(0);
  expect(JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock")).skills).toEqual([
    "foo",
  ]);
  expect(JSON.parse(await readFileText(sandbox.project, "skills-lock.json")).skills.other).toEqual(
    skills.skills.other
  );
  expect(await readFileText(sandbox.project, ".claude/skills/foo/SKILL.md")).toContain("Foreign");
});

test("a first update advances a manifest pin even before agents.lock exists", async () => {
  const sandbox = await createProject();
  const repo = path.join(sandbox.project, "vendor");
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Original"]);
  const pin = await git(repo, ["rev-parse", "HEAD"]);
  const latest = `${Alpha}Upstream\n`;
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `agents = ["codex"]\n[skills]\nalpha = { source = "${pathToFileURL(repo).href}", ref = "${pin}" }\n`,
    "vendor/alpha/SKILL.md": latest,
  });
  await git(repo, ["commit", "-am", "Update alpha"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  const result = await sandbox.agents(["skills", "update"]);
  expect(result.code).toBe(0);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(latest);
  expect(await readFileText(sandbox.project, ".agents/agents.toml")).toContain(head);
});

test("updating one skill preserves unrelated edits and ownership", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor", "--skill", "*"]);
  expect(added.code).toBe(0);
  const edited = `${Beta}Private edits\n`;
  const latest = `${Alpha}New content\n`;
  await writeFiles(sandbox.project, {
    ".agents/skills/beta/SKILL.md": edited,
    "vendor/alpha/SKILL.md": latest,
  });
  const result = await sandbox.agents(["skills", "update", "alpha", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).changes).toMatchObject([{ name: "alpha" }]);
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(edited);
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(latest);
  const lock = JSON.parse(await readFileText(sandbox.project, ".agents/agents.lock"));
  expect(lock.skills).toEqual(["alpha", "beta"]);
});

test("install warns when a local source changes without replacing the installed skill", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);
  await writeFiles(sandbox.project, { "vendor/alpha/SKILL.md": `${Alpha}New content\n` });
  const result = await sandbox.agents(["skills", "install"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Outdated skills: alpha.");
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(Alpha);
});

test("a failed removal keeps the manifest, locks and installed skills intact", async () => {
  const sandbox = await createProject();
  const added = await sandbox.agents(["skills", "add", "./vendor/alpha"]);
  expect(added.code).toBe(0);
  const manifest = await readFileText(sandbox.project, ".agents/agents.toml");
  await writeFiles(sandbox.project, {
    ".agents/agents.toml": `${manifest}\nbeta = "../missing"\n`,
  });
  const before = await snapshotFiles(sandbox.project);
  const result = await sandbox.agents(["skills", "remove", "alpha"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("missing");
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
});

test.each(
  [
    ["--list"],
    ["--copy"],
    ["--skill", "alpha"],
    ["--rename", "renamed"],
    ["./vendor/alpha", "--frozen-lockfile"],
  ].map((args) => ({ args }))
)("invalid install flags $args cannot write any files", async ({ args }) => {
  const sandbox = await createLocalSkillProject();
  const before = await snapshotFiles(sandbox.project);
  const result = await sandbox.agents(["skills", "install", ...args]);
  expect(result.code).toBe(2);
  expect(await snapshotFiles(sandbox.project)).toEqual(before);
});

test("a missing pinned skill blocks a named update but leaves other bulk updates available", async () => {
  const sandbox = await createProject();
  const repo = path.join(sandbox.project, "vendor");
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "--quiet", "-m", "Original"]);
  const pin = await git(repo, ["rev-parse", "HEAD"]);
  const source = pathToFileURL(repo).href;
  const manifest = ".agents/agents.toml";

  const original = `agents = ["claude-code"]
[skills]
alpha = { source = "${source}", ref = "${pin}", path = "alpha" }
beta = { source = "${source}", ref = "${pin}", path = "beta" }
`;

  await writeFiles(sandbox.project, { [manifest]: original });
  const install = await sandbox.agents(["skills", "install"]);
  expect(install.code).toBe(0);
  const before = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  const latest = `${Beta}Updated\n`;
  const edited = `${Alpha}Local edits\n`;
  await git(repo, ["rm", "-r", "alpha"]);
  await writeFiles(sandbox.project, {
    "vendor/beta/SKILL.md": latest,
    ".agents/skills/alpha/SKILL.md": edited,
  });
  await git(repo, ["commit", "-am", "Remove alpha and update beta"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  await rm(path.join(sandbox.project, ".claude/skills/alpha"), { recursive: true });
  const named = await sandbox.agents(["skills", "update", "alpha"]);
  expect(named.code).toBe(1);
  expect(named.stderr).toContain("has no skill named alpha");
  const preview = await sandbox.agents(["skills", "update", "--dry-run", "--json"]);
  expect(preview.code).toBe(0);
  const report = JSON.parse(preview.stdout);
  expect(report.warnings).toContainEqual(expect.stringContaining("missing upstream: alpha"));
  expect(report.changes).toEqual([expect.objectContaining({ name: "beta" })]);
  expect(await readFileText(sandbox.project, manifest)).toBe(original);
  const update = await sandbox.agents(["skills", "update"]);
  expect(update.code).toBe(0);
  expect(update.stderr).toContain("missing upstream: alpha");
  expect(await readFileText(sandbox.project, ".agents/skills/alpha/SKILL.md")).toBe(edited);
  await expect(lstat(path.join(sandbox.project, ".claude/skills/alpha"))).rejects.toThrow();
  expect(await readFileText(sandbox.project, ".agents/skills/beta/SKILL.md")).toBe(latest);
  const after = JSON.parse(await readFileText(sandbox.project, "skills-lock.json"));
  expect(after.skills.alpha).toEqual(before.skills.alpha);
  expect(after.skills.beta.ref).toBe(head);
  expect(Bun.TOML.parse(await readFileText(sandbox.project, manifest))).toMatchObject({
    skills: { alpha: { ref: pin }, beta: { ref: head } },
  });
  const again = await sandbox.agents(["skills", "update"]);
  expect(again.code).toBe(0);
  expect(again.stderr).not.toContain("up to date");
});

test("global sync checks freshness after writing MCP servers and releasing the lock", async () => {
  const sandbox = await createSandbox();
  const checks: Array<boolean> = [];

  const server = Bun.serve({
    port: 0,
    async fetch() {
      const locked = await Bun.file(path.join(sandbox.home, ".agentsrc.write.lock")).exists();
      const configured = await Bun.file(path.join(sandbox.home, ".codex/config.toml")).exists();
      checks.push(!locked && configured);

      return new Response(Alpha);
    },
  });

  try {
    const manifest = `agents = ["codex"]\n[skills]\nalpha = "http://localhost:${server.port}/SKILL.md"\n`;
    await writeFiles(sandbox.home, { ".agents/agents.toml": manifest });
    const first = await sandbox.agents(["sync", "-g"]);
    expect(first.code).toBe(0);
    checks.length = 0;
    await writeFiles(sandbox.home, {
      ".agents/agents.toml": `${manifest}[mcp.db]\ncommand = "db"\n`,
    });
    const sync = await sandbox.agents(["sync", "-g"]);
    expect(sync.code).toBe(0);
    expect(checks).toEqual([true]);
  } finally {
    await server.stop(true);
  }
});

// The native executable does not load Node preloads.
test.skipIf(Boolean(process.env.ARC_TEST_EXECUTABLE))(
  "clone cleanup retries when Git writes one last file during removal",
  async () => {
    const sandbox = await createProject();
    const repo = path.join(sandbox.project, "vendor");
    await git(repo, ["init", "--quiet"]);
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "Original"]);

    await writeFiles(sandbox.project, {
      "late-write.cjs": `
const fs = require("node:fs");
const path = require("node:path");
const rmdir = fs.rmdir;
let injected = false;
fs.rmdir = function (dir, ...args) {
  const root = String(dir);
  if (!injected && path.basename(root).startsWith("agentsrc-git-") && !fs.readdirSync(root).length) {
    injected = true;
    fs.writeFileSync(path.join(root, "late-write"), "");
    fs.writeFileSync("clone-path", root);
  }
  return rmdir.call(this, dir, ...args);
};
`,
    });

    const result = await sandbox.agents(["skills", "add", pathToFileURL(repo).href, "--list"], {
      NODE_OPTIONS: "--require=./late-write.cjs",
    });

    const clone = await readFileText(sandbox.project, "clone-path");
    expect(result.code).toBe(0);
    await expect(lstat(clone)).rejects.toMatchObject({ code: "ENOENT" });
  }
);

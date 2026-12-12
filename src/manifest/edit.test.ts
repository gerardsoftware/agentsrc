import { expect, test } from "bun:test";
import path from "node:path";

import { addManifestEntry, prepareManifestRemoval } from "#manifest/edit.ts";
import { createTempDir, readFileText, writeFiles } from "#test/support/temp.ts";

const Existing = `# team manifest\n[skills]\n# pinned\npdf = { source = "anthropics/skills", ref = "v1" }\n\n[mcp.linear]\nurl = "https://mcp.linear.app/mcp"\n`;

async function createManifest(text?: string) {
  const root = await createTempDir();

  if (text !== undefined) {
    await writeFiles(root, { ".agents/agents.toml": text });
  }

  return { file: path.join(root, ".agents", "agents.toml"), root };
}

test("add creates the manifest when there is none", async () => {
  const { file, root } = await createManifest();

  await addManifestEntry(file, "skills", "pdf", { source: "anthropics/skills" }, { force: false });

  expect(await readFileText(root, ".agents/agents.toml")).toBe(
    `[skills]\npdf = "anthropics/skills"\n`
  );
});

test("a server is added as its own section and the file's comments stay", async () => {
  const { file, root } = await createManifest(Existing);
  const entry = { env: { KEY: "${KEY}" }, package: "npm:@upstash/context7-mcp", version: "^1" };

  await addManifestEntry(file, "mcp", "context7", entry, { force: false });

  expect(await readFileText(root, ".agents/agents.toml")).toBe(
    `${Existing}\n[mcp.context7]\nenv = {KEY = "\${KEY}"}\npackage = "npm:@upstash/context7-mcp"\nversion = "^1"\n`
  );
});

test("adding a name that exists fails and leaves the file unchanged", async () => {
  const { file, root } = await createManifest(Existing);
  const add = addManifestEntry(file, "mcp", "linear", { command: "x" }, { force: false });

  await expect(add).rejects.toThrow("already has the entry mcp.linear");
  expect(await readFileText(root, ".agents/agents.toml")).toBe(Existing);
});

test("force replaces the whole entry, with no field left from the old one", async () => {
  const { file, root } = await createManifest(Existing);

  await addManifestEntry(file, "skills", "pdf", { source: "o/new" }, { force: true });

  const text = await readFileText(root, ".agents/agents.toml");
  expect(text).toContain(`pdf = "o/new"`);
  expect(text).not.toContain("v1");
  expect(text).toContain("# team manifest");
});

test("batch removal drops own entries and ignores absent names without writing", async () => {
  const { file, root } = await createManifest(Existing);
  const workspace = { manifestFile: file, remoteHashes: {} };
  const change = await prepareManifestRemoval(workspace, "mcp", ["linear", "absent"]);

  expect(change.text).toBe(
    `# team manifest\n[skills]\n# pinned\npdf = { source = "anthropics/skills", ref = "v1" }\n`
  );
  expect(await readFileText(root, ".agents/agents.toml")).toBe(Existing);
});

test("batch removal masks inherited entries and overrides that would reveal a parent", async () => {
  const { file, root } = await createManifest(`extends = ["./base.toml"]\n${Existing}`);
  const workspace = { manifestFile: file, remoteHashes: {} };

  await writeFiles(root, {
    ".agents/base.toml":
      '[skills]\nlegacy = "team/skills"\npdf = "team/pdf"\n[mcp.context7]\ncommand = "db"\n',
  });

  const skills = await prepareManifestRemoval(workspace, "skills", ["legacy", "pdf"]);
  const servers = await prepareManifestRemoval(workspace, "mcp", ["context7"]);

  expect(skills.text).toContain("legacy = false");
  expect(skills.text).toContain("pdf = false");
  expect(servers.text).toContain("context7 = false");
  expect(servers.text).toContain("[mcp.linear]");
});

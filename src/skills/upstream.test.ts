import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { createSkillsLock, serializeSkillsLock } from "#lock/skills-lock.ts";
import { checkUpstream, prepareSkills } from "#skills/apply.ts";
import { createSourceCache, parseGitTree } from "#skills/fetch.ts";
import type { GitTreeReader } from "#skills/github.ts";
import { declareSkills, planSkills } from "#skills/plan.ts";
import type { DeclaredSkill, SkillAction } from "#skills/plan.ts";
import { compareProject, fingerprintProject } from "#skills/project-check.ts";
import { createTempDir, writeFiles } from "#test/support/temp.ts";
import { loadWorkspace } from "#workspace.ts";

// Git tree IDs for the one-file alpha and alpha_tool folders in the checkout fixtures.
const Original = "6db0557e110f6beea4e43ba2935b9a11c8813cbe";
const Normalized = "d99d0d681805053a61e36902dcd65b68bcfeebff";
const Alpha = "---\nname: alpha\ndescription: Alpha\n---\n";
const Changed = "2222222222222222222222222222222222222222";

const Tree = {
  sha: Changed,
  truncated: false,
  tree: [
    { path: "skills/alpha", type: "tree", mode: "040000", sha: Original },
    {
      path: "skills/alpha/SKILL.md",
      type: "blob",
      mode: "100644",
      sha: "776c69b3226c23d4dbfdb02d46f8924cce0bbfd1",
      size: 39,
    },
    { path: "skills/beta", type: "tree", mode: "040000", sha: Changed },
    {
      path: "skills/beta/SKILL.md",
      type: "blob",
      mode: "100644",
      sha: "fd47de56f0181cc2b30ea58651eddde56eeb8f94",
      size: 37,
    },
  ],
};

async function fixture(response: (url: string) => Response, gitTree?: GitTreeReader) {
  const root = await createTempDir();
  const lock = createSkillsLock({ kind: "global", root });
  const requests: Array<string> = [];
  const metadata: Array<string> = [];
  const clones: Array<string | undefined> = [];

  const cache = createSourceCache(
    undefined,
    (url) => {
      if (url.startsWith("https://raw.githubusercontent.com/")) {
        metadata.push(url);

        if (url.endsWith("/skills/alpha/SKILL.md")) {
          return Promise.resolve(new Response(Alpha));
        }

        if (url.endsWith("/skills/beta/SKILL.md")) {
          return Promise.resolve(new Response("---\nname: beta\ndescription: Beta\n---\n"));
        }
      } else {
        requests.push(url);
      }

      return Promise.resolve(response(url));
    },
    gitTree
  );

  await writeFiles(root, {
    "skills/alpha/SKILL.md": Alpha,
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: Beta\n---\n",
  });

  cache.fetch = (_, ref) => {
    clones.push(ref);

    return Promise.resolve({ root, dispose: () => Promise.resolve() });
  };

  function declare(name: string, ref?: string, hash = Original): DeclaredSkill {
    lock.skills[name] = {
      source: "org/repo",
      sourceType: "github",
      hash,
      skillPath: `skills/${name}/SKILL.md`,
      extra: {},
      ref,
    };

    return {
      name,
      declaredIn: { kind: "file", path: "agents.toml" },
      entry: { source: "org/repo", ref },
      source: { type: "github", url: "https://github.com/org/repo.git", ref },
      sourceName: name,
      sourcePaths: undefined,
      targets: [],
      declaredTargets: [],
    };
  }

  return { cache, clones, declare, lock, metadata, requests, root };
}

test("checks sibling GitHub folders together and resolves commit pins against HEAD", async () => {
  const { cache, clones, declare, lock, metadata, requests } = await fixture(() =>
    Response.json(Tree)
  );

  const skills = [declare("alpha", Original), declare("beta")];
  expect(await Promise.all(skills.map((skill) => checkUpstream(lock, skill, cache)))).toEqual([
    false,
    true,
  ]);
  expect(requests).toEqual(["https://api.github.com/repos/org/repo/git/trees/HEAD?recursive=1"]);
  expect(metadata).toHaveLength(2);
  expect(clones).toHaveLength(0);
});

test("update downloads only changed skills and preserves branch names", async () => {
  const { cache, clones, declare, lock, requests } = await fixture(() => Response.json(Tree));

  const actions = ["alpha", "beta"].map((name): SkillAction => ({
    kind: "install",
    skill: declare(name, "release/v2"),
    previous: lock.skills[name],
    reason: "update",
    state: "ok",
  }));

  const result = await prepareSkills(lock, actions, cache, {
    names: new Set(["alpha", "beta"]),
    skipMissing: false,
  });

  expect(result.prepared.map((item) => item.action.skill.name)).toEqual(["beta"]);
  expect(requests).toEqual([
    "https://api.github.com/repos/org/repo/git/trees/release%2Fv2?recursive=1",
  ]);
  expect(clones).toEqual(["release/v2"]);
});

test.each([
  ["rate limit", () => new Response("", { status: 403 })],
  ["missing directory", () => Response.json({ ...Tree, tree: [] })],
  ["truncated tree", () => Response.json({ ...Tree, truncated: true })],
  ["invalid response", () => Response.json({})],
])("falls back to Git on %s", async (_, response) => {
  const { cache, clones, declare, lock, requests, root } = await fixture(response);
  await writeFiles(root, { "skills/alpha/SKILL.md": `${Alpha}Updated on next\n` });
  expect(await checkUpstream(lock, declare("alpha", "next"), cache)).toBe(true);
  expect(requests).toHaveLength(1);
  expect(clones).toEqual(["next"]);
});

test("only folders with excluded content need Git verification", async () => {
  const { cache, clones, declare, lock } = await fixture(() =>
    Response.json({
      ...Tree,
      tree: [
        ...Tree.tree.map((entry) =>
          entry.path === "skills/alpha" ? { ...entry, sha: Changed } : entry
        ),
        { path: "skills/alpha/data/metadata.json", type: "blob", mode: "100644", sha: Changed },
      ],
    })
  );

  const statuses = await Promise.all(
    ["alpha", "beta"].map((name) => checkUpstream(lock, declare(name), cache))
  );
  expect(statuses).toEqual([false, true]);
  expect(clones).toHaveLength(1);
});

test("a repository commit SHA cannot stand in for a root skill tree", async () => {
  const { cache, clones, declare, lock, requests, root } = await fixture(() => Response.json(Tree));
  const skill = declare("alpha");
  const locked = lock.skills.alpha;

  if (!locked) {
    throw new Error("Missing alpha lock");
  }

  locked.skillPath = "SKILL.md";
  await writeFiles(root, { "SKILL.md": `${Alpha}Updated at the root\n` });
  expect(await checkUpstream(lock, skill, cache)).toBe(true);
  expect(requests).toHaveLength(0);
  expect(clones).toHaveLength(1);
});

async function projectPlan(refresh: Array<string> = []) {
  const root = await createTempDir();

  await writeFiles(root, {
    ".agents/agents.toml":
      '[skills]\nalpha = "org/repo"\nbeta = "org/repo"\nalias = { source = "org/repo", skill = "alpha" }\n',
    ".agents/agents.lock": JSON.stringify({ version: 1, skills: ["alpha", "beta", "alias"] }),
    ".agents/skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha\n---\n",
    ".agents/skills/beta/SKILL.md": "---\r\nname: beta\r\ndescription: Beta\r\n---\r\n",
    ".agents/skills/alias/SKILL.md": "---\nname: alias\ndescription: Alpha\n---\n",
    "skills-lock.json": JSON.stringify({
      version: 2,
      skills: {
        alpha: {
          source: "org/repo",
          sourceType: "github",
          skillPath: "skills/alpha/SKILL.md",
          computedHash: "0b8066e73544f1fe39bf742a2980fd21c8395931f0eb9f8eb5c08641b79174d9",
        },
        beta: {
          source: "org/repo",
          sourceType: "github",
          skillPath: "skills/beta/SKILL.md",
          computedHash: "51350a799d94ff8ebf544c3f7ab4837aa9dbbbb253a4aaeed7f7124234b682cf",
        },
        alias: {
          source: "org/repo",
          sourceType: "github",
          skillName: "alpha",
          skillPath: "skills/alpha/SKILL.md",
          computedHash: "312e2f940e7298c3054eddaacee550c59a5bdd2ccfcdfbbb5a48f75206a4985e",
        },
      },
    }),
  });

  const flags = { dryRun: false, frozen: false, global: false, local: false, yes: true };
  const workspace = await loadWorkspace({ ...flags, agents: undefined }, root);

  return await planSkills(workspace, declareSkills(workspace), {
    force: false,
    refresh: new Set(refresh),
  });
}

test("project checks share a listing across aliases, CRLF, modes and excluded files", async () => {
  const tree = Tree.tree.map((entry) =>
    entry.type === "blob" ? { ...entry, mode: "100755" } : entry
  );

  tree.push({ path: "skills/beta/docs/metadata.json", type: "blob", mode: "100644", sha: Changed });

  const { cache, clones, requests } = await fixture(() => Response.json({ ...Tree, tree }));
  const plan = await projectPlan();
  const before = serializeSkillsLock(plan.lock);
  const kept = plan.actions.filter((action) => action.kind === "keep");

  const results = await Promise.all(
    kept.map(({ skill }) => checkUpstream(plan.lock, skill, cache))
  );

  expect(results).toEqual([false, false, false]);
  expect(requests).toHaveLength(1);
  expect(clones).toHaveLength(0);
  expect(serializeSkillsLock(plan.lock)).toBe(before);
  expect(JSON.parse(before)).toEqual(await Bun.file(plan.lock.file).json());
});

function alphaTree(sha: string, size: number) {
  return {
    ...Tree,
    tree: [
      { path: "skills/alpha", type: "tree", mode: "040000", sha: Changed },
      { path: "skills/alpha/SKILL.md", type: "blob", mode: "100644", sha, size },
    ],
  };
}

async function checkProjectSkill(cache: ReturnType<typeof createSourceCache>, name = "alpha") {
  const plan = await projectPlan();

  const kept = plan.actions.find((action) => action.kind === "keep" && action.skill.name === name);

  if (kept?.kind !== "keep") {
    throw new Error(`Expected a verified installation of ${name}`);
  }

  return await checkUpstream(plan.lock, kept.skill, cache);
}

test.each([
  ["same-size edit", alphaTree(Changed, 39), true],
  ["large edit", alphaTree(Changed, 100), true],
  ["CRLF upstream", alphaTree("311e7bf075395101161ec3c6a2e99c73013d37e4", 43), false],
  [
    "added file",
    {
      ...Tree,
      tree: [
        ...Tree.tree,
        { path: "skills/alpha/docs/new.md", type: "blob", mode: "100644", sha: Original },
      ],
    },
    true,
  ],
])("a project %s needs only the tree listing", async (_, tree, outdated) => {
  const { cache, clones, requests } = await fixture(() => Response.json(tree));
  expect(await checkProjectSkill(cache)).toBe(outdated);
  expect(requests).toHaveLength(1);
  expect(clones).toHaveLength(0);
});

const Edit = "1f887346a44b3daac0c2fc44d468c0f2f2391336";
const Mixed = "36425c05e1a344cc456b9e24eebe17ca0079c79d";

test.each([
  [Edit, "---\nname: alpha\ndescription: Alpha!\n---\n", true],
  [Mixed, "---\r\nname: alpha\ndescription: Alpha\n---\n", false],
])("sync verifies only the ambiguous blob %s", async (sha, content, outdated) => {
  const { cache, clones, requests } = await fixture((url) =>
    url.includes("/trees/") ? Response.json(alphaTree(sha, 40)) : new Response(content)
  );

  expect(await checkProjectSkill(cache)).toBe(outdated);
  expect(requests).toEqual([
    "https://api.github.com/repos/org/repo/git/trees/HEAD?recursive=1",
    `https://api.github.com/repos/org/repo/git/blobs/${sha}`,
  ]);
  expect(clones).toHaveLength(0);
});

test("sync falls back to Git when blob bytes fail verification", async () => {
  const { cache, clones, requests } = await fixture((url) =>
    url.includes("/trees/") ? Response.json(alphaTree(Edit, 40)) : new Response("x".repeat(40))
  );

  expect(await checkProjectSkill(cache)).toBe(false);
  expect(requests).toHaveLength(2);
  expect(clones).toHaveLength(1);
});

test("project update skips unchanged aliases and line endings", async () => {
  const { cache, clones } = await fixture(() => Response.json(Tree));
  const names = ["alpha", "beta", "alias"];
  const plan = await projectPlan(names);

  const result = await prepareSkills(plan.lock, plan.actions, cache, {
    names: new Set(names),
    skipMissing: false,
  });

  expect(result.prepared).toEqual([]);
  expect(clones).toHaveLength(0);
});

test("project update goes straight to Git for ambiguous content", async () => {
  const { cache, clones, requests } = await fixture(() => Response.json(alphaTree(Edit, 40)));
  const plan = await projectPlan(["alpha"]);

  const result = await prepareSkills(plan.lock, plan.actions, cache, {
    names: new Set(["alpha"]),
    skipMissing: false,
  });

  expect(result.prepared.map(({ action }) => action.skill.name)).toEqual(["alpha"]);
  expect(requests).toHaveLength(1);
  expect(clones).toHaveLength(1);
});

test.each(["missing", "modified"] as const)(
  "update restores a %s installation even when its upstream hash matches",
  async (state) => {
    const { cache, clones, declare, lock, requests } = await fixture(() => Response.json(Tree));
    const skill = declare("alpha");

    const result = await prepareSkills(
      lock,
      [{ kind: "install", skill, previous: lock.skills.alpha, reason: "update", state }],
      cache,
      { names: new Set(["alpha"]), skipMissing: false }
    );

    expect(result.prepared).toHaveLength(1);
    expect(requests).toEqual([]);
    expect(clones).toHaveLength(1);
  }
);

test("sync verifies quoted source names once for the original skill and its alias", async () => {
  const quoted = "ad9b7ba8fe828c6ae21459ad8ea09f1f897f8b1d";

  const { cache, requests, clones } = await fixture((url) =>
    url.includes("/trees/")
      ? Response.json(alphaTree(quoted, 41))
      : new Response('---\nname: "alpha"\ndescription: Alpha\n---\n')
  );

  expect(await Promise.all([checkProjectSkill(cache), checkProjectSkill(cache, "alias")])).toEqual([
    true,
    false,
  ]);
  expect(requests).toHaveLength(2);
  expect(clones).toHaveLength(0);
});

test("project checks fall back when a symlink cannot be compared as file bytes", async () => {
  const tree = [
    ...Tree.tree,
    { path: "skills/alpha/link", type: "blob", mode: "120000", sha: Original },
  ];

  const { cache, clones } = await fixture(() => Response.json({ ...Tree, tree }));

  expect(await checkProjectSkill(cache)).toBe(false);
  expect(clones).toHaveLength(1);
});

test.each([
  ["binary CRLF", "x\0\r\ny", "cc1862a4bb2b9a34f8d84e93ed399b9ed963be79", 4, "outdated"],
  ["double carriage return", "\r\r\n", "d3f5a12faa99758192ecc4ed3fc22c9249232e86", 2, "unknown"],
  ["unchanged mixed endings", "a\nb\r\n", "e89c760d3c636ac716f6cbc955bd100a94af606d", 5, "current"],
] as const)("project comparison respects %s", async (_, text, sha, size, result) => {
  const snapshot = fingerprintProject(
    [{ path: "data", content: Buffer.from(text), mode: 0o644 }],
    "alpha",
    "alpha"
  );

  if (!snapshot) {
    throw new Error("Expected a verified snapshot");
  }

  expect(await compareProject(snapshot, new Map([["data", { sha, size }]]))).toBe(result);
});

test("a malformed downloaded skill falls back to discovery", async () => {
  const sha = "1f2e89f06998e63f6f2e765f412bbce03b74d4b6";

  const { cache, clones } = await fixture((url) =>
    url.includes("/trees/")
      ? Response.json(alphaTree(sha, 35))
      : new Response("---\nname: [\ndescription: Weird\n---\n")
  );

  expect(await checkProjectSkill(cache, "alias")).toBe(false);
  expect(clones).toHaveLength(1);
});

test.each([
  ["per-file size", [262_145], 0],
  ["total size", [262_144, 262_144, 1], 2],
  ["request count", [1, 1, 1, 1], 3],
] as const)(
  "ambiguous downloads respect the %s limit across skills",
  async (_, sizes, expected) => {
    const { cache, declare, requests } = await fixture((url) =>
      url.includes("/trees/") ? Response.json(Tree) : new Response("", { status: 404 })
    );

    const folders = await Promise.all(
      ["alpha", "beta"].map((name) =>
        cache.github(declare(name).source, undefined, `skills/${name}/SKILL.md`, name)
      )
    );

    await Promise.all(
      sizes.map((size, index) =>
        folders[index % 2]?.fetchBlob({ sha: String(index).repeat(40), size })
      )
    );

    expect(requests.filter((url) => url.includes("/blobs/"))).toHaveLength(expected);
  }
);

test("a case collision in the remote path list requires Git verification", async () => {
  const tree = [
    ...Tree.tree,
    { path: "skills/alpha/skill.md", type: "blob", mode: "100644", sha: Original },
  ];

  const { cache, clones } = await fixture(() => Response.json({ ...Tree, tree }));

  expect(await checkProjectSkill(cache)).toBe(false);
  expect(clones).toHaveLength(1);
});

test("a GitHub rate limit stops later requests for other refs", async () => {
  const { cache, clones, declare, lock, requests } = await fixture(
    () => new Response("", { status: 429 })
  );

  await checkUpstream(lock, declare("alpha", "v1"), cache);
  await checkUpstream(lock, declare("beta", "v2"), cache);
  expect(requests).toHaveLength(1);
  expect(clones).toEqual(["v1", "v2"]);
});

test.each(["SKILL.md", "skills/SKILL.md", "alpha/SKILL.md", "new-folder/SKILL.md"])(
  "a new %s can supersede the locked subdirectory",
  async (path) => {
    const content = "---\nname: alpha\ndescription: New root\n---\n";

    const entry = {
      path,
      type: "blob",
      mode: "100644",
      sha: "60a8c36b68a8c101e7e82f174d23e037271bbd37",
      size: 42,
    };

    const { cache, declare, lock, root } = await fixture((url) =>
      url.includes("/trees/")
        ? Response.json({ ...Tree, tree: [...Tree.tree, entry] })
        : new Response(content)
    );

    const skill = declare("alpha");
    expect(await checkUpstream(lock, skill, cache)).toBe(false);
    await writeFiles(root, { [path]: content });
    expect(await checkUpstream(lock, skill, cache)).toBe(true);
  }
);

test.each([
  [
    "SKILL.md filter=example\n",
    "ebc9749cc421caf3d1271ee6a12e4b18d379a323",
    1,
    "skills/beta/.gitattributes",
  ],
  ["* text eol=crlf\n", "92be83e26d2715c1f096e9e9d666ff9a67837a81", 1, ".gitattributes"],
  [
    "* text=auto\n",
    "176a458f94e0ea5272ce67c36bf30b6be9caf623",
    process.platform === "win32" ? 1 : 0,
    ".gitattributes",
  ],
] as const)(
  "checkout attributes %s can change a skill without changing its tree",
  async (rule, sha, count, path) => {
    const attributes = {
      path,
      type: "blob",
      mode: "100644",
      sha,
      size: rule.length,
    };

    const { cache, declare, lock, clones, root } = await fixture((url) =>
      url.includes("/trees/")
        ? Response.json({ ...Tree, tree: [...Tree.tree, attributes] })
        : new Response(rule)
    );

    // The filter applies to a sibling. Only line-ending conversion changes alpha itself.
    const convertsAlpha = path === ".gitattributes" && count === 1;
    if (convertsAlpha) {
      await writeFiles(root, { "skills/alpha/SKILL.md": Alpha.replaceAll("\n", "\r\n") });
    } else if (path === "skills/beta/.gitattributes") {
      await writeFiles(root, {
        "skills/beta/SKILL.md": "---\nname: beta\ndescription: Filtered\n---\n",
      });
    }
    expect(await checkUpstream(lock, declare("alpha"), cache)).toBe(convertsAlpha);
    expect(clones).toHaveLength(count);
  }
);

test.each([
  [
    "Git URL rewrites",
    "git/config",
    '[url "https://mirror.example/"]\n insteadOf = https://github.com/\n',
  ],
  ["CRLF checkout settings", "git/config", "[core]\n eol = CRLF\n"],
  ["global attributes", "git/attributes", "* text eol=crlf\n"],
])("%s require Git verification", async (_, file, content) => {
  const { cache, declare, lock, root, requests, clones } = await fixture(() => Response.json(Tree));
  const previous = process.env.XDG_CONFIG_HOME;
  await writeFiles(root, {
    [file]: content,
    "skills/alpha/SKILL.md": content.includes("insteadOf")
      ? `${Alpha}Mirror copy\n`
      : Alpha.replaceAll("\n", "\r\n"),
  });
  process.env.XDG_CONFIG_HOME = root;

  try {
    expect(await checkUpstream(lock, declare("alpha", "main"), cache)).toBe(true);
    expect(clones).toEqual(["main"]);
    expect(requests).toHaveLength(0);
  } finally {
    if (previous === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previous;
    }
  }
});

test("a skill in skills/ can supersede a locked agent copy", async () => {
  const file = ".agents/skills/alpha/SKILL.md";

  const tree = [
    ...Tree.tree,
    { path: ".agents/skills/alpha", type: "tree", mode: "040000", sha: Original },
    { path: file, type: "blob", mode: "100644", sha: Changed },
  ];

  const { cache, declare, lock, clones, root } = await fixture(() =>
    Response.json({ ...Tree, tree })
  );
  const skill = declare("alpha");
  const locked = lock.skills.alpha;

  if (!locked) {
    throw new Error("Missing alpha lock");
  }

  locked.skillPath = file;
  await writeFiles(root, { [file]: Alpha });
  expect(await checkUpstream(lock, skill, cache)).toBe(false);
  await writeFiles(root, { "skills/alpha/SKILL.md": `${Alpha}Updated in skills/\n` });
  expect(await checkUpstream(lock, skill, cache)).toBe(true);
  expect(clones).toHaveLength(2);
});

test.each(["skills/sibling/SKILL.md", ".agents/skills/alpha-tool/SKILL.md"])(
  "an exact name in %s outranks a normalized match",
  async (path) => {
    // Siblings can appear in either order. Exact names take precedence in both orders.
    const content = "---\nname: alpha_tool\ndescription: Alpha\n---\n";
    const exact = "---\nname: alpha-tool\ndescription: Updated\n---\n";

    const tree = [
      { path: "skills/alpha-tool", type: "tree", mode: "040000", sha: Normalized },
      {
        path: "skills/alpha-tool/SKILL.md",
        type: "blob",
        mode: "100644",
        sha: "feeb08337473c0911d64ca138d86ed9273e17458",
        size: content.length,
      },
      {
        path,
        type: "blob",
        mode: "100644",
        sha: "9b428f7deb0196699480c0ed56d19793636810ed",
        size: exact.length,
      },
    ];

    const { cache, declare, lock, root, clones } = await fixture((url) =>
      url.includes("/trees/")
        ? Response.json({ ...Tree, tree })
        : new Response(url.endsWith(`/${path}`) ? exact : content)
    );

    const skill = declare("alpha-tool", undefined, Normalized);
    await writeFiles(root, { "skills/alpha-tool/SKILL.md": content });
    expect(await checkUpstream(lock, skill, cache)).toBe(false);
    await writeFiles(root, { [path]: exact });

    expect(await checkUpstream(lock, skill, cache)).toBe(true);
    expect(clones).toHaveLength(2);
  }
);

function gitBlobSha(content: string) {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex");
}

test("checks multiple multi-skill repositories and .gitattributes without falling back to Git", async () => {
  const attributes = "*.mp4 filter=lfs diff=lfs merge=lfs -text\n";
  const attributesSha = gitBlobSha(attributes);

  const buildRepo = (repo: string, count: number) => {
    const files = new Map<string, string>([[".gitattributes", attributes]]);
    const tree: Array<{
      path: string;
      type: "tree" | "blob";
      mode: string;
      sha: string;
      size?: number;
    }> = [
      {
        path: ".gitattributes",
        type: "blob",
        mode: "100644",
        sha: attributesSha,
        size: Buffer.byteLength(attributes),
      },
    ];

    for (let index = 0; index < count; index += 1) {
      const name = `skill-${index}`;
      const content = `---\nname: ${name}\ndescription: Skill ${index} in ${repo}\n---\n`;
      const path = `skills/${name}/SKILL.md`;
      files.set(path, content);
      tree.push(
        { path: `skills/${name}`, type: "tree", mode: "040000", sha: Original },
        {
          path,
          type: "blob",
          mode: "100644",
          sha: gitBlobSha(content),
          size: Buffer.byteLength(content),
        }
      );
    }

    return { files, tree: { sha: Changed, truncated: false, tree } };
  };

  const repos = new Map([
    ["org/first", buildRepo("org/first", 12)],
    ["org/second", buildRepo("org/second", 12)],
  ]);

  const { cache, clones, declare, lock, requests } = await fixture((url) => {
    const treeMatch =
      /^https:\/\/api\.github\.com\/repos\/(?<repo>[^/]+\/[^/]+)\/git\/trees\//u.exec(url);

    if (treeMatch?.groups?.repo) {
      const data = repos.get(treeMatch.groups.repo);

      if (data) {
        return Response.json(data.tree);
      }
    }

    const rawMatch =
      /^https:\/\/raw\.githubusercontent\.com\/(?<repo>[^/]+\/[^/]+)\/HEAD\/(?<path>.+)$/u.exec(
        url
      );

    if (rawMatch?.groups?.repo && rawMatch.groups.path) {
      const content = repos.get(rawMatch.groups.repo)?.files.get(rawMatch.groups.path);

      if (content !== undefined) {
        return new Response(content);
      }
    }

    return new Response("", { status: 404 });
  });

  const skills = ["org/first", "org/second"].flatMap((repo) =>
    ["skill-0", "skill-11"].map((name) => {
      const key = `${repo.split("/")[1]}-${name}`;
      const skill = declare(key);
      const locked = lock.skills[key];

      if (!locked) {
        throw new Error(`Missing lock entry for ${key}`);
      }

      locked.source = repo;
      locked.skillPath = `skills/${name}/SKILL.md`;
      locked.skillName = name;

      return {
        ...skill,
        entry: { source: repo },
        source: { type: "github" as const, url: `https://github.com/${repo}.git` },
        sourceName: name,
      };
    })
  );

  expect(await Promise.all(skills.map((skill) => checkUpstream(lock, skill, cache)))).toEqual([
    false,
    false,
    false,
    false,
  ]);
  expect(clones).toHaveLength(0);
  expect(requests).toEqual([
    "https://api.github.com/repos/org/first/git/trees/HEAD?recursive=1",
    "https://api.github.com/repos/org/second/git/trees/HEAD?recursive=1",
  ]);
});

test("nested skills under skills/ ignore agent copies when the locked name is exact", async () => {
  const lockedPath = "skills/engineering/alpha/SKILL.md";
  const agentPath = ".agents/skills/other/SKILL.md";
  const other = "---\nname: other\ndescription: Other\n---\n";

  const tree = {
    sha: Changed,
    truncated: false,
    tree: [
      { path: "skills/engineering/alpha", type: "tree", mode: "040000", sha: Original },
      {
        path: lockedPath,
        type: "blob",
        mode: "100644",
        sha: gitBlobSha(Alpha),
        size: Buffer.byteLength(Alpha),
      },
      { path: ".agents/skills/other", type: "tree", mode: "040000", sha: Changed },
      {
        path: agentPath,
        type: "blob",
        mode: "100644",
        sha: gitBlobSha(other),
        size: Buffer.byteLength(other),
      },
    ],
  };

  const { cache, clones, declare, lock, metadata } = await fixture((url) =>
    url.includes("/trees/")
      ? Response.json(tree)
      : new Response(url.endsWith(`/${lockedPath}`) ? Alpha : other)
  );

  const skill = declare("alpha");
  const locked = lock.skills.alpha;

  if (!locked) {
    throw new Error("Missing alpha lock");
  }

  locked.skillPath = lockedPath;

  expect(await checkUpstream(lock, skill, cache)).toBe(false);
  expect(clones).toHaveLength(0);
  expect(metadata).toEqual([`https://raw.githubusercontent.com/org/repo/HEAD/${lockedPath}`]);
});

test("falls back to a blobless Git tree listing when the GitHub API is rate limited", async () => {
  const gitTrees: Array<string> = [];
  const lsTree = [
    `040000 tree ${Original}\tskills/alpha`,
    `100644 blob ${gitBlobSha(Alpha)}\tskills/alpha/SKILL.md`,
    `040000 tree ${Changed}\tskills/beta`,
    `100644 blob ${gitBlobSha("---\nname: beta\ndescription: Beta\n---\n")}\tskills/beta/SKILL.md`,
    "",
  ].join("\0");

  const { cache, clones, declare, lock, metadata, requests } = await fixture(
    () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    (url) => {
      gitTrees.push(url);

      return Promise.resolve(parseGitTree(lsTree));
    }
  );

  const skills = [declare("alpha"), declare("beta")];
  expect(await Promise.all(skills.map((skill) => checkUpstream(lock, skill, cache)))).toEqual([
    false,
    true,
  ]);
  expect(requests).toEqual(["https://api.github.com/repos/org/repo/git/trees/HEAD?recursive=1"]);
  expect(gitTrees).toEqual(["https://github.com/org/repo.git"]);
  expect(metadata).toHaveLength(2);
  expect(clones).toHaveLength(0);
});

test("skips blobless Git tree fallback on 404 and recovers if the tree reader throws", async () => {
  const gitTrees: Array<string> = [];

  const notFound = await fixture(
    () => new Response("", { status: 404 }),
    (url) => {
      gitTrees.push(url);

      return Promise.resolve([]);
    }
  );

  expect(await checkUpstream(notFound.lock, notFound.declare("alpha"), notFound.cache)).toBe(false);
  expect(gitTrees).toEqual([]);
  expect(notFound.clones).toHaveLength(1);

  const throwing = await fixture(
    () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    () => Promise.reject(new Error("mkdtemp failed"))
  );

  expect(await checkUpstream(throwing.lock, throwing.declare("alpha"), throwing.cache)).toBe(false);
  expect(throwing.clones).toHaveLength(1);
});

test("compressed small responses pass verification even when Content-Length exceeds blob size", async () => {
  const { cache, clones, declare, lock } = await fixture((url) =>
    url.includes("/trees/") ? Response.json(Tree) : new Response("", { status: 404 })
  );

  const encoded = createSourceCache(undefined, (url) => {
    if (url.includes("/trees/")) {
      return Promise.resolve(Response.json(Tree));
    }

    const body = url.endsWith("/skills/alpha/SKILL.md")
      ? Alpha
      : "---\nname: beta\ndescription: Beta\n---\n";

    return Promise.resolve(
      new Response(body, {
        headers: {
          "content-encoding": "gzip",
          "content-length": String(Buffer.byteLength(body) + 20),
        },
      })
    );
  });

  encoded.fetch = cache.fetch;
  expect(await checkUpstream(lock, declare("alpha"), encoded)).toBe(false);
  expect(clones).toHaveLength(0);
});

test("root and skills/ submodules fall back to Git verification", async () => {
  const tree = {
    ...Tree,
    tree: [...Tree.tree, { path: "vendor", type: "commit", mode: "160000", sha: Changed }],
  };

  const { cache, clones, declare, lock } = await fixture(() => Response.json(tree));
  expect(await checkUpstream(lock, declare("alpha"), cache)).toBe(false);
  expect(clones).toHaveLength(1);
});

test("ambiguous project comparisons resolve via raw downloads after a rate-limited Git tree fallback", async () => {
  const edited = "---\nname: alpha\ndescription: Alpha!\n---\n";
  const lsTree = [
    `040000 tree ${Changed}\tskills/alpha`,
    `100644 blob ${gitBlobSha(edited)}\tskills/alpha/SKILL.md`,
    "",
  ].join("\0");

  const { cache, clones, metadata, requests } = await fixture(
    (url) =>
      url.startsWith("https://raw.githubusercontent.com/")
        ? new Response(edited)
        : new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    () => Promise.resolve(parseGitTree(lsTree))
  );

  // Override fixture's hardcoded alpha body so raw returns the edited SKILL.md.
  const rawOnly = createSourceCache(
    undefined,
    (url) => {
      if (url.startsWith("https://raw.githubusercontent.com/")) {
        metadata.push(url);

        return Promise.resolve(new Response(edited));
      }

      requests.push(url);

      return Promise.resolve(
        new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
      );
    },
    () => Promise.resolve(parseGitTree(lsTree))
  );

  rawOnly.fetch = cache.fetch;
  expect(await checkProjectSkill(rawOnly)).toBe(true);
  expect(clones).toHaveLength(0);
  expect(requests).toEqual(["https://api.github.com/repos/org/repo/git/trees/HEAD?recursive=1"]);
  expect(metadata).toEqual([
    "https://raw.githubusercontent.com/org/repo/HEAD/skills/alpha/SKILL.md",
  ]);
});

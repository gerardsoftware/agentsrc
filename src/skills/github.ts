import path from "node:path";

import { z } from "zod";

import { hashGitBlob, isExcludedName } from "#lock/hash.ts";
import {
  ContainerDepth,
  SkippedDirs,
  isAgentSkillDir,
  normalizeSkillName,
  parseFrontmatter,
  sanitizeMetadata,
} from "#skills/discover.ts";
import { getOwnerRepo, isCommitSha } from "#skills/source.ts";
import type { ParsedSource } from "#skills/source.ts";

const RequestTimeoutMs = 2000;
const MaxBlobs = 3;
const MaxCandidateNames = 50;
const MaxRepoRawFiles = 64;
const MaxBlobBytes = 256 * 1024;
const MaxTotalBytes = 512 * 1024;
const MaxRepoRawBytes = 1024 * 1024;
const ShaSchema = z.string().refine(isCommitSha);

const TreeSchema = z.object({
  sha: ShaSchema,
  truncated: z.literal(false),
  tree: z.array(
    z.object({
      path: z.string().min(1),
      mode: z.string(),
      type: z.enum(["tree", "blob", "commit"]),
      sha: ShaSchema,
      size: z.number().int().nonnegative().optional(),
    })
  ),
});

type Entry = z.infer<typeof TreeSchema>["tree"][number];

export type GitHubTreeEntry = Entry;

export type GitHubBlob = Pick<Entry, "sha" | "size"> & { path?: string };

export type GitHubRequest = (url: string, options: RequestInit) => Promise<Response>;

export type GitTreeReader = (
  url: string,
  ref: string | undefined
) => Promise<Array<GitHubTreeEntry> | undefined>;

interface RawBudget {
  spent: number;
  reserved: number;
  files: Map<string, Promise<Buffer | undefined>>;
  waiters: Array<() => void>;
}

/** Share listings by ref and immutable file downloads by SHA within a command. */
export function createGitHubLookup(
  signal?: AbortSignal,
  request: GitHubRequest = fetch,
  readGitTree?: GitTreeReader
) {
  const trees = new Map<string, Promise<ReturnType<typeof indexTree> | undefined>>();
  const blobs = new Map<string, Promise<Buffer | undefined>>();
  const rawByRepo = new Map<string, RawBudget>();
  let blobBytes = 0;
  let apiRateLimited = false;
  let rawRateLimited = false;

  async function get(url: string, accept: string) {
    const isRaw = url.startsWith("https://raw.githubusercontent.com/");

    if ((isRaw ? rawRateLimited : apiRateLimited) || signal?.aborted) {
      return { status: undefined };
    }

    const timeout = AbortSignal.timeout(RequestTimeoutMs);

    const response = await request(url, {
      headers: { Accept: accept, "User-Agent": "agentsrc" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });

    if (response.ok) {
      return { response, status: response.status };
    }

    if (response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0") {
      if (isRaw) {
        rawRateLimited = true;
      } else {
        apiRateLimited = true;
      }
    }

    await response.body?.cancel();

    return { status: response.status };
  }

  async function readTree(source: ParsedSource, ref: string | undefined, url: string) {
    let status: number | undefined;

    try {
      const result = await get(url, "application/vnd.github+json");
      status = result.status;

      if (result.response) {
        return indexTree(TreeSchema.parse(await result.response.json()).tree);
      }
    } catch {
      // Unavailable or incomplete listings fall back to a blobless Git tree or full fetch.
    }

    // A 404 means a private repo or missing ref, where raw metadata fetches would also fail.
    if (readGitTree && status !== 404 && !signal?.aborted) {
      try {
        const entries = await readGitTree(source.url, ref);

        if (entries) {
          return indexTree(entries);
        }
      } catch {
        // Fall back to a full Git fetch if the partial clone cannot run.
      }
    }
  }

  async function readBlob(
    url: string,
    sha: string,
    maxBytes: number,
    expectedSize?: number
  ): Promise<{ content: Buffer | undefined; readBytes: number }> {
    let total = 0;

    try {
      const { response } = await get(url, "application/vnd.github.raw+json");

      if (!response?.body) {
        return { content: undefined, readBytes: 0 };
      }

      const limit = expectedSize ?? maxBytes;
      const declared = Number(response.headers.get("content-length"));
      const isEncoded = response.headers.get("content-encoding") !== null;

      // Skip the preliminary check when Content-Encoding is set: compressed small bodies can be larger.
      if (!isEncoded && declared > limit) {
        await response.body.cancel();

        return { content: undefined, readBytes: 0 };
      }

      const chunks: Array<Uint8Array> = [];
      const body: ReadableStream<Uint8Array> = response.body;

      for await (const chunk of body) {
        total += chunk.length;

        if (total > limit) {
          return { content: undefined, readBytes: total };
        }

        chunks.push(chunk);
      }

      if (expectedSize !== undefined && total !== expectedSize) {
        return { content: undefined, readBytes: total };
      }

      const content = Buffer.concat(chunks, total);

      return { content: hashGitBlob(content) === sha ? content : undefined, readBytes: total };
    } catch {
      // An unverified or interrupted download cannot settle a comparison.
      return { content: undefined, readBytes: total };
    }
  }

  function fetchBlob(repo: string, { sha, size }: GitHubBlob) {
    const existing = blobs.get(sha);

    if (existing) {
      return existing;
    }

    if (
      size === undefined ||
      size > MaxBlobBytes ||
      blobs.size >= MaxBlobs ||
      blobBytes + size > MaxTotalBytes
    ) {
      return;
    }

    blobBytes += size;
    const url = `https://api.github.com/repos/${repo}/git/blobs/${sha}`;

    const pending = (async () => {
      const { content } = await readBlob(url, sha, MaxBlobBytes, size);

      return content;
    })();

    blobs.set(sha, pending);

    return pending;
  }

  function fetchRaw(repo: string, revision: string, entry: Pick<Entry, "path" | "sha" | "size">) {
    const { sha, size } = entry;

    const budget: RawBudget = rawByRepo.get(repo) ?? {
      files: new Map(),
      reserved: 0,
      spent: 0,
      waiters: [],
    };

    rawByRepo.set(repo, budget);

    const existing = budget.files.get(sha);

    if (existing) {
      return existing;
    }

    if (budget.files.size >= MaxRepoRawFiles) {
      return;
    }

    const file = entry.path.split("/").map(encodeURIComponent).join("/");
    const url = `https://raw.githubusercontent.com/${repo}/${revision}/${file}`;

    if (size !== undefined) {
      if (size > MaxBlobBytes || budget.spent + budget.reserved + size > MaxRepoRawBytes) {
        return;
      }

      budget.spent += size;

      const pending = (async () => {
        const { content } = await readBlob(url, sha, MaxBlobBytes, size);

        return content;
      })();

      budget.files.set(sha, pending);

      return pending;
    }

    const pending = (async () => {
      let reservation = 0;

      while (true) {
        if (signal?.aborted) {
          return;
        }

        const remaining = MaxRepoRawBytes - budget.spent;

        if (remaining <= 0) {
          return;
        }

        const needed = Math.min(MaxBlobBytes, remaining);

        if (budget.spent + budget.reserved + needed <= MaxRepoRawBytes) {
          reservation = needed;
          budget.reserved += reservation;
          break;
        }

        // oxlint-disable-next-line no-await-in-loop
        await new Promise<void>((resolve) => {
          budget.waiters.push(resolve);
        });
      }

      let readBytes = 0;

      try {
        const result = await readBlob(url, sha, reservation);
        readBytes = result.readBytes;

        return result.content;
      } finally {
        budget.reserved -= reservation;
        budget.spent += readBytes;

        for (const wake of budget.waiters.splice(0)) {
          wake();
        }
      }
    })();

    budget.files.set(sha, pending);

    return pending;
  }

  return async (
    source: ParsedSource,
    ref: string | undefined,
    skillPath: string,
    sourceName: string
  ) => {
    const repo = getOwnerRepo(source);

    if (!repo || source.url !== `https://github.com/${repo}.git`) {
      return;
    }

    const revision = encodeURIComponent(ref ?? "HEAD");
    const url = `https://api.github.com/repos/${repo}/git/trees/${revision}?recursive=1`;
    const pending = trees.get(url) ?? readTree(source, ref, url);
    trees.set(url, pending);

    const tree = await pending;
    const folder = tree?.folders.get(skillPath);

    if (!tree || !folder) {
      return;
    }

    const dir = path.posix.dirname(skillPath);
    const candidates = competingSkills(tree.skills, tree.submodules, source.subpath, dir);

    if (!candidates) {
      return;
    }

    const attributeEntries = tree.attributes.filter((entry) =>
      appliesToSkill(entry.path, dir, candidates)
    );

    const [matches, attributes] = await Promise.all([
      Promise.all(
        candidates.map(async (entry) => {
          const name = readName(await fetchRaw(repo, revision, entry));

          if (!name) {
            return false;
          }

          return entry.path === skillPath
            ? name.toLowerCase() === sourceName.toLowerCase()
            : normalizeSkillName(name) !== normalizeSkillName(sourceName);
        })
      ),
      Promise.all(attributeEntries.map((entry) => fetchRaw(repo, revision, entry))),
    ]);

    if (matches.includes(false) || attributes.some(hasTransformAttribute)) {
      return;
    }

    return {
      ...folder,
      fetchBlob: (blob: GitHubBlob) =>
        blob.path !== undefined && (blob.size === undefined || apiRateLimited)
          ? fetchRaw(repo, revision, { ...blob, path: blob.path })
          : fetchBlob(repo, blob),
    };
  };
}

function hasTransformAttribute(content: Buffer | undefined) {
  // LFS smudging is disabled by the clone command. Other filters can change bytes.
  if (!content) {
    return true;
  }

  const text = content.toString();

  return (
    /\s(?:eol=crlf|ident|working-tree-encoding=|filter=(?!lfs(?:\s|$)))/iu.test(text) ||
    (process.platform === "win32" && /\s(?:text|crlf)(?:=|\s|$)/iu.test(text))
  );
}

function appliesToSkill(file: string, dir: string, candidates: Array<Entry>) {
  const owner = path.posix.dirname(file);

  return (
    dir === "." ||
    owner === "." ||
    `${dir}/`.startsWith(`${owner}/`) ||
    file.startsWith(`${dir}/`) ||
    candidates.some((entry) => entry.path.startsWith(`${owner}/`))
  );
}

function readName(content: Buffer | undefined) {
  try {
    const { data } = parseFrontmatter(content?.toString() ?? "");

    return data && sanitizeMetadata(data.description) && sanitizeMetadata(data.name);
  } catch {
    // Leave malformed frontmatter to discovery in a checkout.
  }
}

/** Verify sibling names without assuming filesystem order. An exact name wins across containers. */
function competingSkills(
  skills: Array<Entry>,
  submodules: Array<Entry>,
  subpath: string | undefined,
  dir: string
) {
  const root = path.posix.join(subpath?.replaceAll("\\", "/") ?? "", ".");
  const candidates: Array<Entry> = [];

  if (dir === root) {
    return candidates;
  }

  const primary = path.posix.join(root, "skills");
  const parent = path.posix.dirname(dir);
  const inPrimary = isPrimarySkillDir(dir, primary);
  let needsExactName = false;

  for (const entry of submodules) {
    const sub = entry.path;

    if (root !== "." && sub !== root && !sub.startsWith(`${root}/`)) {
      continue;
    }

    if (
      sub === root ||
      sub === primary ||
      dir.startsWith(`${sub}/`) ||
      path.posix.dirname(sub) === root ||
      sub.startsWith(`${primary}/`)
    ) {
      return;
    }

    if (parent === root || inPrimary) {
      needsExactName = true;
      continue;
    }

    return;
  }

  for (const entry of skills) {
    const candidate = path.posix.dirname(entry.path);

    if (
      candidate === dir ||
      (root !== "." && candidate !== root && !candidate.startsWith(`${root}/`))
    ) {
      continue;
    }

    if (
      candidate === root ||
      dir.startsWith(`${candidate}/`) ||
      path.posix.dirname(candidate) === root
    ) {
      return;
    }

    if (parent === root || (inPrimary && !candidate.startsWith(`${primary}/`))) {
      needsExactName = true;
      continue;
    }

    if (!inPrimary || entry.mode === "120000" || candidates.length >= MaxCandidateNames) {
      return;
    }

    candidates.push(entry);
  }

  if (needsExactName) {
    const locked = skills.find((entry) => path.posix.dirname(entry.path) === dir);

    if (!locked || candidates.length >= MaxCandidateNames) {
      return;
    }

    candidates.push(locked);
  }

  return candidates;
}

function isPrimarySkillDir(dir: string, primary: string) {
  if (!dir.startsWith(`${primary}/`)) {
    return false;
  }

  const parts = dir.slice(primary.length + 1).split("/");

  return (
    parts.length <= ContainerDepth && parts.slice(0, -1).every((part) => !SkippedDirs.has(part))
  );
}

function indexTree(entries: Array<Entry>) {
  const folders = new Map<string, { hash?: string; files: Map<string, GitHubBlob> }>();
  const directories = new Map<string, string>();

  // GitHub's top-level SHA can identify the commit. Only directory entries supply tree IDs.
  for (const entry of entries) {
    if (entry.type === "tree") {
      directories.set(entry.path, entry.sha);
    }

    if (entry.type === "blob" && path.posix.basename(entry.path) === "SKILL.md") {
      folders.set(entry.path, { files: new Map() });
    }
  }

  const skills = entries.filter((entry) => folders.has(entry.path));
  const submodules = entries.filter((entry) => entry.type === "commit");

  const attributes = entries.filter(
    (entry) => path.posix.basename(entry.path) === ".gitattributes"
  );

  const hasSourceLock = entries.some((entry) => entry.path === "skills-lock.json");

  for (const [file, folder] of folders) {
    const dir = path.posix.dirname(file);

    // Discovery reads the source lock to distinguish installed copies from published skills.
    if (hasSourceLock && isAgentSkillDir(dir)) {
      folders.delete(file);
    } else {
      folder.hash = directories.get(dir);
    }
  }

  for (const entry of entries) {
    let dir = path.posix.dirname(entry.path);

    while (true) {
      const key = path.posix.join(dir, "SKILL.md");
      const folder = folders.get(key);

      if (folder) {
        const relative = dir === "." ? entry.path : entry.path.slice(dir.length + 1);

        const excluded = relative
          .split("/")
          .some((name, i, parts) =>
            isExcludedName(name, i < parts.length - 1 || entry.type === "tree")
          );

        if (excluded) {
          folder.hash = undefined;
        } else if (entry.type === "commit" || entry.mode === "120000") {
          folders.delete(key);
        } else if (entry.type === "blob") {
          folder.files.set(relative, entry);
        }
      }

      const parent = path.posix.dirname(dir);

      if (parent === dir) {
        break;
      }

      dir = parent;
    }
  }

  return { folders, skills, submodules, attributes };
}

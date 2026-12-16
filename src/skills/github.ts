import path from "node:path";

import { z } from "zod";

import { hashGitBlob, isExcludedName } from "#lock/hash.ts";
import {
  isAgentSkillDir,
  normalizeSkillName,
  parseFrontmatter,
  sanitizeMetadata,
} from "#skills/discover.ts";
import { getOwnerRepo, isCommitSha } from "#skills/source.ts";
import type { ParsedSource } from "#skills/source.ts";

const RequestTimeoutMs = 2500;
const MaxBlobs = 3;
const MaxCandidateNames = 10;
const MaxBlobBytes = 256 * 1024;
const MaxTotalBytes = 512 * 1024;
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

export type GitHubBlob = Pick<Entry, "sha" | "size">;

export type GitHubRequest = (url: string, options: RequestInit) => Promise<Response>;

/** Share listings by ref and immutable file downloads by SHA within a command. */
export function createGitHubLookup(signal?: AbortSignal, request: GitHubRequest = fetch) {
  const trees = new Map<string, Promise<ReturnType<typeof indexTree> | undefined>>();
  const blobs = new Map<string, Promise<Buffer | undefined>>();
  const metadata = new Map<string, Promise<Buffer | undefined>>();
  let bytes = 0;
  let rateLimited = false;

  async function get(url: string, accept: string) {
    if (rateLimited || signal?.aborted) {
      return;
    }

    const timeout = AbortSignal.timeout(RequestTimeoutMs);

    const response = await request(url, {
      headers: { Accept: accept, "User-Agent": "agentsrc" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });

    if (response.ok) {
      return response;
    }

    if (response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0") {
      rateLimited = true;
    }

    await response.body?.cancel();
  }

  async function readTree(url: string) {
    try {
      const response = await get(url, "application/vnd.github+json");

      if (response) {
        return indexTree(TreeSchema.parse(await response.json()).tree);
      }
    } catch {
      // Unavailable or incomplete listings fall back to the normal Git fetch.
    }
  }

  async function readBlob(url: string, sha: string, size: number) {
    try {
      const response = await get(url, "application/vnd.github.raw+json");

      if (!response?.body) {
        return;
      }

      const content = Buffer.alloc(size);
      let offset = 0;

      const body: ReadableStream<Uint8Array> = response.body;

      for await (const chunk of body) {
        if (offset + chunk.length > size) {
          return;
        }

        content.set(chunk, offset);
        offset += chunk.length;
      }

      if (offset === size && hashGitBlob(content) === sha) {
        return content;
      }
    } catch {
      // An unverified or interrupted download cannot settle a comparison.
    }
  }

  function fetchBlob(repo: string, { sha, size }: GitHubBlob, rawPath?: string) {
    const url = rawPath
      ? `https://raw.githubusercontent.com/${repo}/${rawPath}`
      : `https://api.github.com/repos/${repo}/git/blobs/${sha}`;

    const cache = rawPath ? metadata : blobs;
    const existing = cache.get(sha);

    if (existing) {
      return existing;
    }

    if (
      size === undefined ||
      size > MaxBlobBytes ||
      cache.size >= (rawPath ? MaxCandidateNames : MaxBlobs) ||
      bytes + size > MaxTotalBytes
    ) {
      return;
    }

    bytes += size;
    const pending = readBlob(url, sha, size);
    cache.set(sha, pending);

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
    const pending = trees.get(url) ?? readTree(url);
    trees.set(url, pending);

    const tree = await pending;
    const folder = tree?.folders.get(skillPath);

    if (!tree || !folder) {
      return;
    }

    const dir = path.posix.dirname(skillPath);
    const candidates = competingSkills(tree.skills, source.subpath, dir);

    if (!candidates) {
      return;
    }

    const matches = await Promise.all(
      candidates.map(async (entry) => {
        const file = entry.path.split("/").map(encodeURIComponent).join("/");
        const name = readName(await fetchBlob(repo, entry, `${revision}/${file}`));

        if (!name) {
          return false;
        }

        return entry.path === skillPath
          ? name.toLowerCase() === sourceName.toLowerCase()
          : normalizeSkillName(name) !== normalizeSkillName(sourceName);
      })
    );

    if (matches.includes(false)) {
      return;
    }

    for (const entry of tree.attributes) {
      if (appliesToSkill(entry.path, dir, candidates)) {
        // oxlint-disable-next-line no-await-in-loop
        const content = await fetchBlob(repo, entry);

        // LFS smudging is disabled by the clone command. Other filters can change bytes.
        if (
          !content ||
          /\s(?:eol=crlf|ident|working-tree-encoding=|filter=(?!lfs(?:\s|$)))/iu.test(
            content.toString()
          ) ||
          (process.platform === "win32" && /\s(?:text|crlf)(?:=|\s|$)/iu.test(content.toString()))
        ) {
          return;
        }
      }
    }

    return { ...folder, fetchBlob: (blob: GitHubBlob) => fetchBlob(repo, blob) };
  };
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
function competingSkills(skills: Array<Entry>, subpath: string | undefined, dir: string) {
  const root = path.posix.join(subpath?.replaceAll("\\", "/") ?? "", ".");
  const candidates: Array<Entry> = [];

  if (dir === root) {
    return candidates;
  }

  const primary = path.posix.join(root, "skills");
  const parent = path.posix.dirname(dir);
  let needsExactName = false;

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

    if (parent === root || (parent === primary && !candidate.startsWith(`${primary}/`))) {
      needsExactName = true;
      continue;
    }

    if (
      !dir.startsWith(`${primary}/`) ||
      entry.mode === "120000" ||
      candidates.length >= MaxCandidateNames
    ) {
      return;
    }

    candidates.push(entry);
  }

  if (needsExactName) {
    const locked = skills.find((entry) => path.posix.dirname(entry.path) === dir);

    if (!locked) {
      return;
    }

    candidates.push(locked);
  }

  return candidates;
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

  return { folders, skills, attributes };
}

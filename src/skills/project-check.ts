import { hashGitBlob, normalizeLineEndings } from "#lock/hash.ts";
import type { SkillFile } from "#lock/hash.ts";
import { normalizeSkillName, parseFrontmatter, setFrontmatterName } from "#skills/discover.ts";
import type { GitHubBlob } from "#skills/github.ts";

export type CheckResult = "current" | "outdated" | "unknown";

type Download = (blob: GitHubBlob) => Promise<Buffer | undefined> | undefined;

type Fingerprint = ReturnType<typeof fingerprint>;

function fingerprint(content: Buffer) {
  const raw = hashGitBlob(content);
  const normalized = normalizeLineEndings(content);
  const hash = normalized === content ? raw : hashGitBlob(normalized);

  if (content.includes(0)) {
    return { raw, hash, binary: true };
  }

  // A second normalization of CR CR LF would change the project hash.
  if (normalized.includes("\r\n")) {
    return { raw, hash };
  }

  const crlf = normalized.includes("\n")
    ? Buffer.from(normalized.toString("latin1").replaceAll("\n", "\r\n"), "latin1")
    : normalized;

  return {
    raw,
    hash,
    crlf: crlf.length === normalized.length ? hash : hashGitBlob(crlf),
    min: normalized.length,
    max: crlf.length,
  };
}

export function fingerprintProject(files: Array<SkillFile>, name: string, sourceName: string) {
  const fingerprints = new Map<string, Fingerprint>();
  let alias;

  for (const file of files) {
    if (file.path === "SKILL.md" && name !== sourceName) {
      const source = setFrontmatterName(file.content.toString("utf8"), sourceName);
      const restored = Buffer.from(setFrontmatterName(source, name));
      const installed = normalizeLineEndings(file.content);

      if (!normalizeLineEndings(restored).equals(installed)) {
        return;
      }

      alias = { name, hash: hashGitBlob(installed) };
      fingerprints.set(file.path, fingerprint(Buffer.from(source)));
    } else {
      fingerprints.set(file.path, fingerprint(file.content));
    }
  }

  return { fingerprints, alias, sourceName };
}

export type ProjectSnapshot = NonNullable<ReturnType<typeof fingerprintProject>>;

function compareBlob(local: Fingerprint, blob: GitHubBlob): CheckResult {
  if (blob.sha === local.raw) {
    return "current";
  }

  if (local.binary) {
    return "outdated";
  }

  if (local.min === undefined) {
    return "unknown";
  }

  if (blob.sha === local.hash || blob.sha === local.crlf) {
    return "current";
  }

  // Only mixed line endings can produce a size strictly between the LF and CRLF variants.
  if (blob.size !== undefined && (blob.size <= local.min || blob.size >= local.max)) {
    return "outdated";
  }

  return "unknown";
}

/** A checkout can collapse case variants or normalize Unicode filenames. */
function checkPathDifference(paths: Iterable<string>): CheckResult {
  const seen = new Set<string>();

  for (const path of paths) {
    const key = path.toLowerCase();

    if (seen.has(key) || path.includes("\\") || Buffer.byteLength(path) !== path.length) {
      return "unknown";
    }

    seen.add(key);
  }

  return "outdated";
}

export async function compareProject(
  snapshot: ProjectSnapshot,
  files: ReadonlyMap<string, GitHubBlob>,
  download?: Download
): Promise<CheckResult> {
  const { fingerprints, alias } = snapshot;

  if (files.size !== fingerprints.size) {
    return checkPathDifference(files.keys());
  }

  const unresolved = [];

  for (const [path, local] of fingerprints) {
    const blob = files.get(path);

    if (!blob) {
      return checkPathDifference(files.keys());
    }

    const result = compareBlob(local, blob);

    if (result === "current") {
      continue;
    }

    // Rewriting a YAML name can lose quoting or comments. Verify the installed form.
    const renamed = path === "SKILL.md" ? alias : undefined;

    if (result === "outdated" && !renamed) {
      return "outdated";
    }

    unresolved.push({ path, blob, hash: renamed?.hash ?? local.hash });
  }

  for (const { path, blob, hash } of unresolved) {
    // Stop at the first difference instead of spending the whole request budget.
    // oxlint-disable-next-line no-await-in-loop
    const bytes = await download?.(blob);

    if (!bytes) {
      return "unknown";
    }

    const content = path === "SKILL.md" ? getInstalledMarkdown(bytes, snapshot) : bytes;

    if (!content) {
      return "unknown";
    }

    if (hashGitBlob(normalizeLineEndings(content)) !== hash) {
      return "outdated";
    }
  }

  return "current";
}

function getInstalledMarkdown(bytes: Buffer, { alias, sourceName }: ProjectSnapshot) {
  const raw = bytes.toString("utf8");

  try {
    const { data } = parseFrontmatter(raw);

    if (!data || normalizeSkillName(data.name) !== normalizeSkillName(sourceName)) {
      return;
    }
  } catch {
    return;
  }

  return alias ? Buffer.from(setFrontmatterName(raw, alias.name)) : bytes;
}

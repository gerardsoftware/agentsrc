import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { Platforms } from "./ci-artifacts.js";

export async function reportSizes({ github, context, core }) {
  const { repo, payload } = context;
  const pull = payload.pull_request;
  const directory = path.join(process.env.RUNNER_TEMP, "candidate");
  const files = readdirSync(directory);
  const { data: release } = await github.rest.repos.getLatestRelease(repo);
  const tag = release.tag_name;
  if (!/^v\d+\.\d+\.\d+$/u.test(tag)) {
    throw new Error("Unexpected release tag");
  }

  const binaries = await Promise.all(
    Platforms.map(async (platform) => {
      const file = files.find((name) => name.endsWith(`-${platform}.tar.gz`));
      if (!file) {
        throw new Error(`Missing candidate archive for ${platform}`);
      }
      const candidate = path.join(directory, file);
      const current = executableSize(platform, candidate);
      const asset = release.assets.find(
        ({ name }) => name === `agentsrc-${tag}-${platform}.tar.gz`
      );
      let previous;
      if (asset) {
        try {
          const { data } = await github.rest.repos.getReleaseAsset({
            ...repo,
            asset_id: asset.id,
            headers: { accept: "application/octet-stream" },
          });
          previous = executableSize(platform, "-", Buffer.from(data));
        } catch (error) {
          core.warning(`Missing executable baseline for ${platform}. ${error.message}`);
        }
      }
      const [os, arch] = platform.split("-");
      const label = { linux: "Linux", macos: "macOS", windows: "Windows" }[os];
      return row(label + " " + (arch === "arm64" ? "ARM64" : arch), previous, current);
    })
  );

  const tarball = files.find((name) => name.endsWith(".tgz"));
  const current = measurePackage(path.join(directory, tarball));
  let previous;
  try {
    previous = measurePackage("agentsrc@" + tag.slice(1));
  } catch (error) {
    core.warning("Missing npm baseline. " + error.message);
  }

  const body = `# Build Size Report

Compared with [${tag}](https://github.com/${repo.owner}/${repo.repo}/releases/tag/${tag}). All sizes are in MiB.

## Binaries

| Platform | Before | After | Change |
| :--- | ---: | ---: | ---: |
${binaries.join("\n")}

## Package

| Metric | Before | After | Change |
| :--- | ---: | ---: | ---: |
${row("JavaScript Bundle", previous?.bundle, current.bundle)}
${row("Unpacked Package", previous?.unpacked, current.unpacked)}
${row("Install Size", previous?.install, current.install)}
${row("Production Dependencies", previous?.count, current.count, true)}

Install size includes production dependencies installed by npm on Linux x64 with scripts disabled. The dependency count includes transitive packages.

🟢 No increase · 🟡 Increase under 5% · 🔴 Increase ≥5% · ⚪ No baseline
`;
  await core.summary.addRaw(body).write();

  if (
    pull.head.repo.full_name !== `${repo.owner}/${repo.repo}` ||
    pull.user.login === "dependabot[bot]"
  ) {
    return;
  }

  const { data: latest } = await github.rest.pulls.get({ ...repo, pull_number: pull.number });
  if (latest.head.sha !== pull.head.sha || latest.state !== "open") {
    return;
  }

  await github.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}", {
    ...repo,
    pull_number: pull.number,
    identifier: "build-size",
    type: "generic",
    body,
    commit_oid: pull.head.sha,
  });
}

// Ubuntu's GNU tar lists the byte length without extracting or running the binary.
function executableSize(platform, archive, input) {
  const entry = platform.startsWith("windows-") ? "arc.exe" : "arc";
  const listing = execFileSync("tar", ["--numeric-owner", "-tvzf", archive, entry], {
    input,
    encoding: "utf8",
  });
  const size = Number(listing.trim().split(/\s+/u)[2]);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid size for ${entry}`);
  }
  return size;
}

function measurePackage(spec) {
  const cwd = mkdtempSync(path.join(process.env.RUNNER_TEMP, "arc-install-"));
  try {
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        cwd,
        "--ignore-scripts",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        spec,
      ],
      { cwd }
    );
    const modules = path.join(cwd, "node_modules");
    const lock = JSON.parse(readFileSync(path.join(modules, ".package-lock.json"), "utf8"));
    const result = {
      bundle: 0,
      unpacked: 0,
      install: 0,
      count: Object.keys(lock.packages).filter((name) => name && name !== "node_modules/agentsrc")
        .length,
    };
    for (const file of readdirSync(modules, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) {
        continue;
      }
      const full = path.join(file.parentPath, file.name);
      const relative = path.relative(modules, full);
      if (relative === ".package-lock.json") {
        continue;
      }
      const bytes = statSync(full).size;
      result.install += bytes;
      if (relative.startsWith("agentsrc/") && !relative.startsWith("agentsrc/node_modules/")) {
        result.unpacked += bytes;
        if (relative.startsWith("agentsrc/dist/") && relative.endsWith(".js")) {
          result.bundle += bytes;
        }
      }
    }
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function row(label, before, after, count = false) {
  const format = (value) => (count ? String(value) : (value / 1_048_576).toFixed(2));
  if (before === undefined) {
    return `| ${label} | — | ${format(after)} | — ⚪ |`;
  }
  const delta = after - before;
  const percent = before ? (delta / before) * 100 : 0;
  const light = delta <= 0 ? "🟢" : delta * 100 >= before * 5 ? "🔴" : "🟡";
  const change = count || !before ? String(delta) : percent.toFixed(2) + "%";
  return `| ${label} | ${format(before)} | ${format(after)} | ${delta > 0 ? "+" : ""}${change} ${light} |`;
}

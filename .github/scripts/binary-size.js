import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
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

  const rows = await Promise.all(
    Platforms.map(async (platform) => {
      const file = files.find((name) => name.endsWith(`-${platform}.tar.gz`));
      if (!file) {
        throw new Error(`Missing candidate archive for ${platform}`);
      }
      const candidate = path.join(directory, file);
      const current = {
        download: statSync(candidate).size,
        executable: executableSize(platform, candidate),
      };
      const asset = release.assets.find(
        ({ name }) => name === `agentsrc-${tag}-${platform}.tar.gz`
      );
      const previous = { download: asset?.size };
      if (asset) {
        try {
          const { data } = await github.rest.repos.getReleaseAsset({
            ...repo,
            asset_id: asset.id,
            headers: { accept: "application/octet-stream" },
          });
          previous.executable = executableSize(platform, "-", Buffer.from(data));
        } catch (error) {
          core.warning(`Missing executable baseline for ${platform}. ${error.message}`);
        }
      }
      return { platform, current, previous };
    })
  );

  const views = ["download", "executable"].map((metric) => view(rows, metric, tag));
  await core.summary
    .addHeading(`Arc binary size vs ${tag}`)
    .addRaw(views.map((v) => v.table).join("\n"))
    .write();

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

  const css = readFileSync(new URL("./binary-size.css", import.meta.url), "utf8");
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Arc binary size</title><style>${css}</style></head><body>
    <header><strong>Arc · Binary size</strong><small>PR #${pull.number} · ${pull.head.sha.slice(0, 7)} vs ${tag}</small></header>
    <input type="radio" id="download" name="metric" checked><label for="download">Download</label>
    <input type="radio" id="executable" name="metric"><label for="executable">Executable</label>
    ${views.map((v) => v.html).join("")}
    <footer>Sizes in MiB. Deltas use unrounded bytes. A dash means the release measurement is unavailable.</footer>
    <details><summary>How sizes are measured</summary>Download measures the compressed .tar.gz file.
    Executable measures arc or arc.exe once, excluding aliases. Bars scale to the largest absolute percentage change in each view.</details></body></html>`;
  await github.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}", {
    ...repo,
    pull_number: pull.number,
    identifier: "binary-size",
    type: "embedded_html",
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

function signed(value, digits) {
  return (value > 0 ? "+" : "") + value.toFixed(digits);
}

function view(rows, metric, tag) {
  const name = metric === "download" ? "Download" : "Executable";
  const values = rows.map(({ platform, current, previous }) => {
    const before = previous[metric];
    const after = current[metric];
    const delta = after - before;
    return { platform, before, after, delta, percent: (delta / before) * 100 };
  });
  const comparable = values.filter((v) => v.before);
  const largest = comparable.toSorted((a, b) => b.percent - a.percent)[0];
  const scale = Math.max(...comparable.map((v) => Math.abs(v.percent))) || 1;
  const mean = comparable.reduce((sum, v) => sum + v.percent, 0) / comparable.length;
  const smaller = comparable.filter((v) => v.delta < 0).length;
  const stats = largest
    ? `<div class="stats">
    <div>Mean change<b>${signed(mean, 2)}%</b>Across ${comparable.length} targets</div>
    <div>Largest increase<b>${largest.percent > 0 ? signed(largest.percent, 2) + "%" : "None"}</b>${largest.percent > 0 ? largest.platform : ""}</div>
    <div>Smaller builds<b>${smaller} / ${comparable.length}</b>Compared with ${tag}</div></div>`
    : "<p>No comparable release assets.</p>";
  const lines = values.map(({ platform, before, after, delta, percent }) => {
    const bar = before ? `<i style="width:${(Math.abs(percent) / scale) * 46}%"></i>` : "";
    return `<tr class="${delta < 0 ? "down" : "up"}"><td>${platform}</td>
      <td>${before ? (before / 1_048_576).toFixed(2) : "—"}</td><td>${(after / 1_048_576).toFixed(2)}</td>
      <td>${before ? signed(delta / 1024, 1) : "—"}</td><td class="plot">${bar}</td>
      <td>${before ? signed(percent, 2) + "%" : "—"}</td></tr>`;
  });
  const table = `<table><caption>${name} (MiB)</caption>
    <thead><tr><th>Platform</th><th>${tag}</th><th>PR</th><th>Δ KiB</th><th class="plot"></th><th>Δ %</th></tr></thead>
    <tbody>${lines.join("")}</tbody></table>`;
  return {
    table,
    html: `<section class="${metric}">${stats}<div class="scroll">${table}</div></section>`,
  };
}

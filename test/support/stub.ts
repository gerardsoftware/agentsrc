import { chmod } from "node:fs/promises";
import path from "node:path";

import type { Sandbox } from "#test/support/cli.ts";
import { writeFiles } from "#test/support/temp.ts";

/** Puts an executable named `name` that runs the Node script `body` first on the sandbox PATH. */
export async function stub(sandbox: Sandbox, name: string, body: string) {
  return await writeStub(path.join(sandbox.home, "bin"), name, body);
}

/**
 * Puts an `opencode` stub in `bin` that reports a supported version, so tests don't depend on the
 * OpenCode installed on the machine. Returns a PATH with `bin` first.
 */
export async function stubOpenCode(bin: string) {
  return await writeStub(bin, "opencode", String.raw`process.stdout.write("2.0.0\n");`);
}

/** Writes an executable named `name` into `bin`. Returns a PATH with `bin` first. */
async function writeStub(bin: string, name: string, body: string) {
  if (process.platform === "win32") {
    // A real executable exercises PATH lookup without relying on POSIX shebangs or cmd shims.
    const source = path.join(bin, `${name}.cjs`);
    await writeFiles(bin, { [`${name}.cjs`]: body });

    const result = await Bun.build({
      compile: { aot: true, outfile: path.join(bin, `${name}.exe`), trim: true },
      entrypoints: [source],
      minify: true,
    });

    if (!result.success) {
      throw new AggregateError(result.logs, `Failed to compile the ${name} test executable.`);
    }
  } else {
    await writeFiles(bin, { [name]: `#!/usr/bin/env node\n${body}\n` });
    await chmod(path.join(bin, name), 0o755);
  }

  return { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
}

/**
 * Puts a `claude` stub on the PATH that stores servers as `claude mcp` 2.1.332 does. Local servers
 * of every worktree go under the main worktree's key, with `args: []` added, and each write leaves
 * a backup in the config directory. Each call is logged to `argv.jsonl` in the home directory. With
 * `CLAUDE_STUB_FAIL` set, `add-json` fails without storing anything. During concurrent writes,
 * `CLAUDE_STUB_LOCK` checks that the invoking process owns the lock for the entire write.
 */
export async function stubClaude(sandbox: Sandbox) {
  return await stub(
    sandbox,
    "claude",
    `
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + "/argv.jsonl", JSON.stringify(args) + "\\n");
const lock = process.env.CLAUDE_STUB_LOCK;
const holder = lock && fs.readFileSync(lock, "utf8");
if (lock && JSON.parse(holder).pid !== process.ppid) {
  throw new Error("The caller does not own the write lock");
}
if (args[1] === "add-json" && process.env.CLAUDE_STUB_FAIL) {
  process.stderr.write("stub failure\\n");
  process.exit(1);
}
const dir = process.env.CLAUDE_CONFIG_DIR || process.env.HOME;
const file = path.join(dir, ".claude.json");
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
const key = () => {
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return path.dirname(fs.realpathSync(common));
};
const scope = args[args.indexOf("--scope") + 1];
const table = scope === "user" ? config : ((config.projects ??= {})[key()] ??= {});
const servers = (table.mcpServers ??= {});
const name = args[args.indexOf("--") + 1];
if (args[1] === "add-json") servers[name] = { args: [], ...JSON.parse(args[args.indexOf("--") + 2]) };
if (args[1] === "remove") delete servers[name];
async function store() {
  // Let a competing command start between reading the config and replacing it.
  if (process.env.CLAUDE_STUB_GATE) {
    const response = await fetch(process.env.CLAUDE_STUB_GATE);
    if (!response.ok) throw new Error("Could not start competing write");
  }
  fs.mkdirSync(path.join(dir, "backups"), { recursive: true });
  fs.writeFileSync(path.join(dir, "backups", ".claude.json.backup"), JSON.stringify(config));
  fs.writeFileSync(file, JSON.stringify(config));
  if (lock && fs.readFileSync(lock, "utf8") !== holder) {
    throw new Error("The write lock changed while storing the server");
  }
}
store().catch(error => { console.error(error); process.exitCode = 1; });
`
  );
}

import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { testEnvironment } from "#test/support/environment.ts";

const Source = path.resolve(import.meta.dirname, "..");
const Root = await mkdtemp(path.join(await realpath(tmpdir()), "arc-"));
const Work = path.join(Root, "work");
const Project = path.join(Work, "repo");
const Home = path.join(Work, "home");
const Temp = path.join(Work, "tmp");

try {
  await mkdir(Project, { recursive: true });
  await mkdir(Home);
  await mkdir(Temp);
  await writeFile(path.join(Root, "canary"), "untouched");

  // The build replaces dist, and npm pack reads the package from its cwd.
  await Promise.all(
    [
      ".github/scripts",
      "bunfig.toml",
      "LICENSE",
      "package.json",
      "README.md",
      "scripts",
      "src",
      "test",
      "tsconfig.json",
    ].map(async (name) => {
      await cp(path.join(Source, name), path.join(Project, name), { recursive: true });
    })
  );
  await symlink(path.join(Source, "node_modules"), path.join(Project, "node_modules"), "junction");

  const executable = process.env.ARC_TEST_EXECUTABLE;

  const child = Bun.spawn([...isolation(), process.execPath, "test", ...process.argv.slice(2)], {
    cwd: Project,
    env: {
      ...testEnvironment(Home, Temp),
      ARC_TEST_EXECUTABLE: executable && path.resolve(executable),
      ARC_TEST_ROOT: Root,
    },
    stdio: ["inherit", "inherit", "inherit"],
  });

  // Let finally clean the copy on cancellation as well as ordinary test failures.
  process.once("SIGINT", () => child.kill("SIGINT"));
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  process.exitCode = await child.exited;
} finally {
  await rm(Root, { recursive: true, force: true });
}

function isolation() {
  if (process.platform === "linux") {
    return [
      "bwrap",
      "--die-with-parent",
      "--unshare-pid",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      // /dev hides the outer directory when TMPDIR is on /dev/shm.
      "--ro-bind",
      Root,
      Root,
      "--bind",
      Work,
      Work,
      "--chdir",
      Project,
      "--",
    ];
  }

  if (process.platform === "darwin") {
    const profile = `(version 1)
      (allow default)
      (deny file-write*)
      (allow file-write* (subpath (param "WORK")) (literal "/dev/null") (literal "/dev/tty")
        (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))`;

    return ["/usr/bin/sandbox-exec", "-D", `WORK=${Work}`, "-p", profile];
  }

  // Each GitHub-hosted Windows job gets a fresh VM. Never fall back to an unguarded local run.
  if (process.platform === "win32" && process.env.RUNNER_ENVIRONMENT === "github-hosted") {
    return [];
  }

  throw new Error(
    "Run tests in a disposable Linux VM with bubblewrap or on a hosted Windows runner."
  );
}

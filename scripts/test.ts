import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { testEnvironment } from "#test/support/environment.ts";

const Source = path.resolve(import.meta.dirname, "..");
const Root = await mkdtemp(path.join(await realpath(tmpdir()), "arc-"));
const Project = path.join(Root, "repo");
const Home = path.join(Root, "home");
const Temp = path.join(Root, "tmp");

try {
  await mkdir(Project, { recursive: true });
  await mkdir(Home);
  await mkdir(Temp);

  // The build replaces dist, and npm pack reads the package from its cwd.
  // Finish all copies before cleanup, even when one source is missing.
  const copies = await Promise.allSettled(
    [
      ".github/scripts",
      "bunfig.toml",
      "docs",
      "LICENSE",
      "node_modules",
      "package.json",
      "README.md",
      "scripts",
      "src",
      "test",
      "tsconfig.json",
    ].map(async (name) => {
      await cp(path.join(Source, name), path.join(Project, name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    })
  );

  const failure = copies.find((copy) => copy.status === "rejected");

  if (failure) {
    throw failure.reason;
  }

  const executable = process.env.ARC_TEST_EXECUTABLE;

  const child = Bun.spawn([process.execPath, "test", ...process.argv.slice(2)], {
    cwd: Project,
    env: {
      ...testEnvironment(process.env, Home, Temp),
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

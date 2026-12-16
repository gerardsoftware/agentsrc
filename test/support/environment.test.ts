import { describe, expect, it } from "bun:test";
import path from "node:path";

import { testEnvironment } from "#test/support/environment.ts";

describe("testEnvironment", () => {
  it("an empty parent environment", () => {
    expect(testEnvironment({}, "home")).toStrictEqual({
      APPDATA: path.join("home", "AppData", "Roaming"),
      ComSpec: undefined,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: "home",
      LOCALAPPDATA: path.join("home", "AppData", "Local"),
      PATH: "",
      PATHEXT: undefined,
      SystemRoot: undefined,
      TEMP: "home",
      TMP: "home",
      TMPDIR: "home",
      USERPROFILE: "home",
      XDG_CACHE_HOME: path.join("home", ".cache"),
    });
  });

  it("a caller with provider settings and a separate fixture temp directory", () => {
    const parent = {
      CLAUDE_CONFIG_DIR: "private",
      CODEX_HOME: "private",
      ComSpec: "cmd.exe",
      GIT_CONFIG_NOSYSTEM: "0",
      GIT_DIR: "private",
      HOME: "private",
      PATH: "bin",
      PATHEXT: ".EXE",
      PI_CODING_AGENT_DIR: "private",
      SystemRoot: "Windows",
      T3_HOME: "private",
      TMPDIR: "private",
      USERPROFILE: "private",
      XDG_CACHE_HOME: "private",
      XDG_CONFIG_HOME: "private",
      XDG_STATE_HOME: "private",
    };

    expect(testEnvironment(parent, "home", "tmp")).toStrictEqual({
      APPDATA: path.join("home", "AppData", "Roaming"),
      ComSpec: "cmd.exe",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: "home",
      LOCALAPPDATA: path.join("home", "AppData", "Local"),
      PATH: "bin",
      PATHEXT: ".EXE",
      SystemRoot: "Windows",
      TEMP: "tmp",
      TMP: "tmp",
      TMPDIR: "tmp",
      USERPROFILE: "home",
      XDG_CACHE_HOME: path.join("home", ".cache"),
    });
  });
});

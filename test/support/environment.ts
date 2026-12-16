import path from "node:path";

/** Allow only platform essentials. Provider overrides, Git hooks and credentials stay outside. */
export function testEnvironment(parent: NodeJS.ProcessEnv, home: string, temp = home) {
  return {
    APPDATA: path.join(home, "AppData/Roaming"),
    ComSpec: parent.ComSpec,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: home,
    LOCALAPPDATA: path.join(home, "AppData/Local"),
    PATH: parent.PATH ?? "",
    PATHEXT: parent.PATHEXT,
    SystemRoot: parent.SystemRoot,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    USERPROFILE: home,
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
}

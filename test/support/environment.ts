import path from "node:path";

/** Allow only platform essentials. Provider overrides, Git hooks and credentials stay outside. */
export function testEnvironment(home: string, temp = home) {
  return {
    APPDATA: path.join(home, "AppData/Roaming"),
    ComSpec: process.env.ComSpec,
    HOME: home,
    LOCALAPPDATA: path.join(home, "AppData/Local"),
    PATH: process.env.PATH ?? "",
    PATHEXT: process.env.PATHEXT,
    SystemRoot: process.env.SystemRoot,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    USERPROFILE: home,
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
}

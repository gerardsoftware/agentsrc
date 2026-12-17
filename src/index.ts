// Keep explicit resource management available across supported Node versions.
import "core-js/actual/async-disposable-stack/index.js";
import { execute } from "crustjs";

import { App } from "#cli.ts";
import { Ui } from "#ui.ts";

await Ui.withLedger(async () => {
  const code = await execute(App);
  Ui.finishChanges(code === 0 ? undefined : "Command failed.");
});

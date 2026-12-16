import type { Action } from "#mcp/plan.ts";
import type { Scope } from "#scope.ts";
import { Ui } from "#ui.ts";

/**
 * Carries out a plan, one harness change at a time. Removals come first in the plan. `onApplied`
 * hears of each change that succeeded, so a failure can tell what was written before it.
 */
export async function applyActions(
  scope: Scope,
  actions: Array<Action>,
  onApplied?: (action: Action) => void
) {
  for (const action of actions) {
    // Two actions can edit the same harness file, so they must not run at the same time.
    // oxlint-disable-next-line no-await-in-loop
    await applyAction(scope, action, onApplied === undefined);
    onApplied?.(action);
  }
}

async function applyAction(scope: Scope, action: Action, report: boolean) {
  if (action.kind === "remove") {
    await action.adapter.mcp.remove(scope, action.name);

    if (report) {
      Ui.info(`- ${action.name} (${action.adapter.id})`);
    }

    return;
  }

  const target = await action.adapter.mcp.add(scope, action.server);

  if (report) {
    Ui.info(`+ ${action.server.name} (${action.adapter.id}) -> ${target}`);
  }
}

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** Background work a send on `selection` would stop: all of it when the model or provider changes. */
export function backgroundWorkStoppedBySwitch(input: {
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly thread:
    | Pick<EnvironmentThreadShell, "providerInstanceId" | "modelSelection">
    | undefined;
  readonly selection: ModelSelection;
}): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  if (input.thread === undefined || input.tasks.length === 0) return [];
  const changed =
    input.selection.instanceId !== input.thread.providerInstanceId ||
    !modelSelectionsEqual(input.thread.modelSelection, input.selection);
  return changed ? input.tasks : [];
}

const MAX_NAMED = 3;

export function switchStopsWorkQuestion(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  m: MessageResolver = mSource,
): string {
  const named = tasks
    .slice(0, MAX_NAMED)
    .map((task) => task.description ?? task.command ?? task.taskId)
    .join(", ");
  const more = tasks.length - MAX_NAMED;
  const work = more > 0 ? m(msg`${{ named }} and ${{ more }} more`) : named;
  const count = tasks.length;
  return count === 1
    ? m(
        msg`Switching stops 1 running background task: ${{ work }}. The new model is told what stopped so it can rerun it. Switch anyway?`,
      )
    : m(
        msg`Switching stops ${{ count }} running background tasks: ${{ work }}. The new model is told what stopped so it can rerun it. Switch anyway?`,
      );
}

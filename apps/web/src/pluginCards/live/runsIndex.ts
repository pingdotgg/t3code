import { runThreadIds, runTitle } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginLiveState, PluginRun, ThreadId } from "@t3tools/contracts";

import type { EnvironmentLiveState } from "./liveStateIndex";

/** @public */
export interface RunSidebarGroup {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly slug: string;
  readonly label: string;
  readonly run: PluginRun;
  readonly live: PluginLiveState;
  readonly driverThreadId: ThreadId | null;
  readonly supervisorThreadId: ThreadId | null;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

export function runSidebarGroups(
  states: ReadonlyArray<EnvironmentLiveState>,
): ReadonlyArray<RunSidebarGroup> {
  const groups: RunSidebarGroup[] = [];
  for (const { environmentId, state } of states) {
    if (state === null) continue;
    for (const run of state.runs ?? []) {
      groups.push({
        key: `${environmentId}:run:${run.slug}`,
        environmentId,
        slug: run.slug,
        label: runTitle(run, state),
        run,
        live: state,
        driverThreadId: run.roles.driver.threadId,
        supervisorThreadId: run.roles.supervisor.threadId,
        threadIds: [...runThreadIds([run])],
      });
    }
  }
  return groups.toSorted(
    (a, b) => a.label.localeCompare(b.label) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

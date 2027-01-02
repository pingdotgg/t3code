import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, msg } from "gt-i18n";

import { atomCommandFailureMessage, isAtomCommandInterrupted } from "./state/runtime.ts";

/** Every selected environment's tasks as one list, and what is still missing from it. */
export function scheduledTaskList<Environment extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<Environment>,
  live: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>;
  }>,
  /** The selected project's checkouts; null lists every task. */
  projects: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }> | null,
) {
  const sources = environments.map((environment) => {
    const result = live.find((entry) => entry.environmentId === environment.environmentId)?.result;
    const data = result === undefined ? null : Option.getOrNull(AsyncResult.value(result));
    // A dropped connection keeps the tasks it had, without a row that pushes them down.
    return {
      environment,
      data,
      failure: data === null && result?._tag === "Failure" ? result : null,
    };
  });
  return {
    rows: sources.flatMap(({ environment, data }) =>
      (data?.tasks ?? [])
        .filter(
          (task) =>
            projects === null ||
            projects.some(
              (project) =>
                project.environmentId === environment.environmentId &&
                project.id === task.projectId,
            ),
        )
        .map((task) => ({ environment, task, timeZone: data?.timeZone })),
    ),
    failures: sources.flatMap(({ environment, failure }) =>
      failure === null ? [] : [{ environment, failure }],
    ),
    loading: sources.some(({ data, failure }) => data === null && failure === null),
    /** No environment has a task, in any project. */
    empty: sources.every(({ data, failure }) => failure === null && data?.tasks.length === 0),
  };
}

/** Why an environment's tasks are missing, shown when its line is tapped. */
export function scheduledTaskListProblem(
  failure: AsyncResult.Failure<ScheduledTaskListResult, unknown>,
  resolve: M,
): string {
  return isAtomCommandInterrupted(failure)
    ? resolve(msg("The connection dropped before the tasks loaded."))
    : atomCommandFailureMessage(failure, resolve);
}

/** What follows the environment's name on a task's line, in a list of several environments. */
export function scheduledTaskScheduleLine(
  task: Pick<ScheduledTask, "blockedByPolicy" | "enabled">,
  schedule: string,
  resolve: M,
): string {
  if (task.blockedByPolicy) return resolve(msg("Can't run"));
  return task.enabled ? schedule : resolve(msg`Paused · ${{ schedule }}`);
}

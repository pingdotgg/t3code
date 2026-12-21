import {
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  WS_METHODS,
} from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The tasks the server runs on a schedule. */
export interface ScheduledTasksOptions {
  /** None unless set (see `fixtures/ScheduledTasks.ts`). */
  readonly tasks?: ReadonlyArray<ScheduledTask>;
}

/**
 * Scheduled tasks as the server keeps them: every save, switch, run or delete streams the whole
 * list to open subscriptions, as the server's subscription does.
 */
export const install = (ctx: ServerContext, options: ScheduledTasksOptions = {}) => {
  let tasks = options.tasks ?? [];
  const list = () => ({ tasks, timeZone: "UTC" });
  const stream = subscription(ctx.host, WS_METHODS.scheduledTasksSubscribe, () => [list()]);
  const save = (task: ScheduledTask) => {
    tasks = [...tasks.filter((existing) => existing.id !== task.id), task];
    stream.push(list());
    return { task };
  };
  const existing = (id: string, operation: string) => {
    const task = tasks.find((candidate) => candidate.id === id);
    if (task !== undefined) return Effect.succeed(task);
    ctx.miss(`${operation} of unknown scheduled task ${id}`);
    return Effect.fail(new ScheduledTaskError({ message: "Scheduled task not found." }));
  };

  let created = 0;
  const upserts = answer(ctx.host, WS_METHODS.scheduledTasksUpsert, (input) =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      if (input.schedule.type === "webhook") {
        ctx.miss("a webhook task's save, which the fake server does not sign; give it as data");
        return yield* new ScheduledTaskError({ message: "Webhook tasks are not supported here." });
      }
      const stored = input.id === undefined ? undefined : yield* existing(input.id, "save");
      const task: ScheduledTask = {
        id: stored?.id ?? ScheduledTaskId.make(`task-${ctx.idPrefix}-${++created}`),
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule: input.schedule,
        projectId: input.projectId,
        threadId: input.unbindThread ? null : (input.threadId ?? stored?.threadId ?? null),
        sendMode: input.sendMode ?? stored?.sendMode ?? "queue",
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: stored?.createdBy ?? input.createdBy ?? "user",
        creationSource: stored?.creationSource ?? input.creationSource ?? "web",
        createdAt: stored?.createdAt ?? now,
        updatedAt: now,
        nextRunAt: stored?.nextRunAt ?? null,
        lastRunAt: stored?.lastRunAt ?? null,
        lastRunStatus: stored?.lastRunStatus ?? "never",
        lastRunError: stored?.lastRunError ?? null,
        runCount: stored?.runCount ?? 0,
        ...(input.gateScript == null ? {} : { gateScript: input.gateScript }),
      };
      return save(task);
    }),
  );
  const switches = answer(ctx.host, WS_METHODS.scheduledTasksSetEnabled, ({ id, enabled }) =>
    Effect.map(existing(id, "switch"), (task) => save({ ...task, enabled })),
  );
  const runs = answer(ctx.host, WS_METHODS.scheduledTasksRunNow, ({ id }) =>
    Effect.gen(function* () {
      const task = yield* existing(id, "run");
      const now = DateTime.formatIso(yield* DateTime.now);
      return save({
        ...task,
        lastRunAt: now,
        lastRunStatus: "running",
        lastRunInProgress: true,
        runCount: task.runCount + 1,
      });
    }),
  );
  const deletes = answer(ctx.host, WS_METHODS.scheduledTasksDelete, ({ id }) =>
    Effect.map(existing(id, "delete"), (task) => {
      tasks = tasks.filter((candidate) => candidate.id !== task.id);
      stream.push(list());
      return { id: task.id };
    }),
  );
  return { upserts, switches, runs, deletes, current: () => tasks };
};

export type FakeScheduledTasks = ReturnType<typeof install>;

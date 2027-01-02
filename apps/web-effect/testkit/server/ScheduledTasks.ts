import {
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskWebhookDelivery,
  ScheduledTaskWebhookDeliveryId,
} from "@t3tools/contracts/scheduledTask";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import { scheduledTaskNextRunAt, scheduledTaskSave } from "@t3tools/shared/scheduledTaskSchedule";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** The scheduled tasks this server keeps. */
export interface ScheduledTasksOptions {
  /** Tasks saved before the story; none unless set. */
  readonly tasks?: ReadonlyArray<ScheduledTask>;
}

const iso = (now: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(now));

/**
 * Scheduled tasks as the server saves them (the shared save the server's service runs), streamed
 * whole on every change. A run finishes at once; a webhook task's endpoint keeps a token and
 * whether a signing secret is stored, never the secret.
 */
export const install = (ctx: ServerContext, options: ScheduledTasksOptions = {}) => {
  const { host } = ctx;
  let tasks: ReadonlyArray<ScheduledTask> = options.tasks ?? [];
  const deliveries: Array<ScheduledTaskWebhookDelivery> = [];
  const stream = subscription(host, WS_METHODS.scheduledTasksSubscribe, () => [{ tasks }]);
  const notFound = (id: ScheduledTaskId) =>
    Effect.fail(new ScheduledTaskError({ message: "Schedule task not found.", taskId: id }));
  const change = (task: ScheduledTask) => {
    tasks = tasks.some((entry) => entry.id === task.id)
      ? tasks.map((entry) => (entry.id === task.id ? task : entry))
      : [...tasks, task];
    stream.push([{ tasks }]);
    return { task };
  };
  const find = (id: ScheduledTaskId) => tasks.find((task) => task.id === id) ?? null;
  let created = 0;
  let tokens = 0;
  const upserts = answer(host, WS_METHODS.scheduledTasksUpsert, (input) =>
    Effect.gen(function* () {
      const id =
        input.id ??
        ScheduledTaskId.make(`scheduled-task:${input.commandId ?? `${ctx.idPrefix}-${++created}`}`);
      const existing = find(id);
      if (input.requireExisting === true && existing === null) return yield* notFound(id);
      const { task } = scheduledTaskSave({
        id,
        input,
        existing,
        initial: existing,
        now: yield* DateTime.now,
      });
      const signature = input.schedule.type === "webhook" ? input.schedule.signature : undefined;
      const webhook =
        input.schedule.type !== "webhook"
          ? {}
          : {
              webhook: {
                path:
                  existing?.webhook?.path ??
                  `/api/hooks/${encodeURIComponent(id)}/token-${ctx.idPrefix}-${++tokens}`,
                url: null,
                hasSecret:
                  signature != null &&
                  (signature.secret !== undefined || existing?.webhook?.hasSecret === true),
              },
            };
      return change({ ...task, ...webhook });
    }),
  );
  answer(host, WS_METHODS.scheduledTasksSetEnabled, ({ id, enabled }) =>
    Effect.gen(function* () {
      const task = find(id);
      if (task === null) return yield* notFound(id);
      const now = yield* DateTime.now;
      return change({
        ...task,
        enabled,
        nextRunAt: scheduledTaskNextRunAt({ enabled, schedule: task.schedule }, now),
        updatedAt: iso(now),
      });
    }),
  );
  const runs = answer(host, WS_METHODS.scheduledTasksRunNow, ({ id }) =>
    Effect.gen(function* () {
      const task = find(id);
      if (task === null) return yield* notFound(id);
      return change({
        ...task,
        lastRunAt: iso(yield* DateTime.now),
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: task.runCount + 1,
      });
    }),
  );
  answer(host, WS_METHODS.scheduledTasksDelete, ({ id }) => {
    tasks = tasks.filter((task) => task.id !== id);
    stream.push([{ tasks }]);
    return { id };
  });
  answer(host, WS_METHODS.scheduledTasksListWebhookDeliveries, ({ id }) => ({
    deliveries: deliveries
      .filter((delivery) => delivery.taskId === id)
      .map(
        ({ query: _q, headers: _h, body: _b, bodyTruncated: _t, renderedPrompt: _r, ...summary }) =>
          summary,
      ),
  }));
  answer(host, WS_METHODS.scheduledTasksGetWebhookDelivery, ({ id, deliveryId }) => {
    const delivery = deliveries.find((entry) => entry.taskId === id && entry.id === deliveryId);
    return delivery === undefined
      ? Effect.fail(new ScheduledTaskError({ message: "Delivery not found.", taskId: id }))
      : Effect.succeed({ delivery });
  });
  return {
    upserts,
    runs,
    current: () => tasks,
    /** Another client saves the task, and every subscriber receives the list again. */
    saveElsewhere: (task: ScheduledTask) => change(task),
    /** A sender posts JSON to a webhook task's endpoint, which the server accepts and keeps. */
    receiveWebhook: (id: ScheduledTaskId, body: string) =>
      Effect.map(DateTime.now, (now) => {
        deliveries.push({
          id: ScheduledTaskWebhookDeliveryId.make(`delivery-${deliveries.length + 1}`),
          taskId: id,
          receivedAt: iso(now),
          method: "POST",
          contentType: "application/json",
          bodyBytes: body.length,
          outcome: "accepted",
          signatureVerified: false,
          missingFields: [],
          error: null,
          query: "",
          headers: { "content-type": "application/json" },
          body,
          bodyTruncated: false,
          renderedPrompt: null,
        });
      }),
  };
};

export type FakeScheduledTasks = ReturnType<typeof install>;

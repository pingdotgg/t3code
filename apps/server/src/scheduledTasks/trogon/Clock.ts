import {
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskClockStatus,
} from "@t3tools/contracts/scheduledTask";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../../serverActivation.ts";
import { TaskClock, type Tasks, type OnOccurrence } from "../TaskClock.ts";
import { deliver, interruptedDelivery } from "./Delivery.ts";
import { makeReconciler } from "./Reconcile.ts";
import * as Transport from "./Transport.ts";
import { makeWire } from "./Wire.ts";

type TrogonStatus = Extract<ScheduledTaskClockStatus, { readonly kind: "trogon" }>;

const RETRY_MS = 5_000;
// Re-reading credentials can prompt a secret provider unlock, so repeated failures back off.
const MAX_CREDENTIAL_RETRY_MS = 5 * 60_000;

const retry =
  (onFailure: (error: ScheduledTaskError) => Effect.Effect<void>) =>
  <A, R>(effect: Effect.Effect<A, ScheduledTaskError, R>) =>
    Effect.suspend(() => {
      let credentialFailures = 0;
      return effect.pipe(
        Effect.tapError((error) => {
          credentialFailures =
            error.message === Transport.UNREADABLE_CREDENTIALS ? credentialFailures + 1 : 0;
          return Effect.logWarning("Retrying scheduler operation", {
            message: error.message,
            taskId: error.taskId,
          }).pipe(Effect.andThen(onFailure(error)));
        }),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- the scoped consumer and pending SQLite commands must recover after a broker outage
        Effect.retry(
          Schedule.spaced(RETRY_MS).pipe(
            Schedule.modifyDelay(() =>
              Effect.succeed(
                credentialFailures === 0
                  ? RETRY_MS
                  : Math.min(RETRY_MS * 2 ** (credentialFailures - 1), MAX_CREDENTIAL_RETRY_MS),
              ),
            ),
          ),
        ),
      );
    });

const sameStatus = (a: TrogonStatus, b: TrogonStatus) =>
  a.connection === b.connection &&
  a.lastError === b.lastError &&
  a.lastSyncedAt === b.lastSyncedAt &&
  a.unconfirmedTimers === b.unconfirmedTimers &&
  a.unboundTasks === b.unboundTasks;

const PENDING_COMMANDS = new Set(["create", "pause", "resume", "remove"]);

export const layer = Layer.effect(
  TaskClock,
  Effect.gen(function* () {
    const local = yield* TaskClock;
    const sql = yield* SqlClient.SqlClient;
    const config = yield* Transport.readConfig;
    const [prior] = yield* sql<{ owner: string }>`SELECT owner FROM trogon_task_schedules LIMIT 1`;
    const owner = config?.owner ?? prior?.owner;
    // A schedule edit can remove the final timer while a dispatch is still running.
    const recovery = interruptedDelivery(sql);
    if (owner === undefined) return TaskClock.of({ ...local, interruptedDelivery: recovery });
    // Even if cleanup is offline, a later opt-in must not replay slots already run locally.
    if (!config) yield* sql`UPDATE trogon_task_schedules SET retired = 1 WHERE retired = 0`;
    if (config && prior && config.owner !== prior.owner) {
      return yield* new ScheduledTaskError({
        message:
          "Switch to the local clock and finish removing timers before changing scheduler owners.",
      });
    }
    const secrets = yield* SecretResolver;
    const updates = yield* Queue.sliding<void>(1);
    const invalidate = Queue.offer(updates, undefined).pipe(Effect.asVoid);
    const status = yield* SubscriptionRef.make<TrogonStatus>({
      kind: "trogon",
      owner,
      configuration: yield* Transport.readStatusConfiguration,
      connection: "connecting",
      unconfirmedTimers: 0,
      unboundTasks: 0,
    });
    const patch = (change: (current: TrogonStatus) => TrogonStatus) =>
      SubscriptionRef.update(status, change);
    const failed = (error: ScheduledTaskError) =>
      patch((current) => ({ ...current, lastError: error.message }));
    const measure = Effect.fn("Trogon.measure")(function* (tasks: Tasks) {
      const bindings = yield* sql<{ task_id: string; state: string; retired: number }>`
          SELECT task_id, state, retired FROM trogon_task_schedules`;
      const bound = new Set(bindings.filter((b) => !b.retired).map((b) => b.task_id));
      const list = yield* tasks.list;
      yield* patch((current) => ({
        ...current,
        unconfirmedTimers: bindings.filter((b) => PENDING_COMMANDS.has(b.state)).length,
        unboundTasks: list.filter(
          ({ id, enabled, schedule, nextRunAt }) =>
            enabled &&
            schedule.type !== "webhook" &&
            !(schedule.type === "once" && nextRunAt === null) &&
            !bound.has(id),
        ).length,
      }));
    });
    const synced = Effect.gen(function* () {
      const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* patch(({ lastError: _, ...current }) => ({ ...current, lastSyncedAt: at }));
    });
    return TaskClock.of({
      ...local,
      interruptedDelivery: recovery,
      invalidate: config ? invalidate : local.invalidate,
      status: config
        ? SubscriptionRef.changes(status).pipe(Stream.changesWith(sameStatus))
        : local.status,
      register: Effect.fn("Trogon.register")(function* <E, R>(
        onOccurrence: OnOccurrence<E, R>,
        tasks: Tasks,
      ) {
        if (!config) yield* local.register(onOccurrence, tasks);
        const run = Effect.gen(function* () {
          const nc = yield* Transport.connect({ owner });
          yield* patch((current) => ({ ...current, connection: "connected" }));
          const { sync: reconcile } = makeReconciler({
            sql,
            owner,
            wire: makeWire(nc, owner),
            changed: tasks.changed,
          });
          const sync = (current: ReadonlyArray<ScheduledTask>) =>
            reconcile(current).pipe(
              Effect.tap(() => synced),
              Effect.ensuring(measure(tasks).pipe(Effect.ignore)),
            );
          if (!config) return yield* reconcile([]);
          // SQLite retains both desired tasks and unfinished commands across a lost connection.
          yield* invalidate;
          // Command replies can beat the projection. Re-read current intent on a short retry
          // so newly saved timers do not wait for the outage backoff.
          const synchronize = tasks.list.pipe(
            Effect.flatMap(sync),
            Effect.retry({ times: 2, schedule: Schedule.exponential("100 millis") }),
          );
          const resync = Queue.take(updates).pipe(
            Effect.andThen(retry(failed)(synchronize)),
            Effect.forever,
          );
          return yield* Transport.consume(nc, config, (delivery) =>
            deliver(sql, owner, tasks, onOccurrence, delivery, invalidate),
          ).pipe(Effect.raceFirst(resync));
        }).pipe(
          Effect.provideService(SecretResolver, secrets),
          Effect.scoped,
          retry((error) =>
            patch((current) => ({ ...current, connection: "retrying", lastError: error.message })),
          ),
        );
        yield* forkParked(run);
      }),
    });
  }),
);

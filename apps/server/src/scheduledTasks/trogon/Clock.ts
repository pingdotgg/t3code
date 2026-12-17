import { ScheduledTaskError } from "@t3tools/contracts";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../../serverActivation.ts";
import { TaskClock, type Tasks, type OnOccurrence } from "../TaskClock.ts";
import { deliver, interruptedDelivery } from "./Delivery.ts";
import { makeReconciler } from "./Reconcile.ts";
import * as Transport from "./Transport.ts";
import { makeWire } from "./Wire.ts";

const retry = <A, R>(effect: Effect.Effect<A, ScheduledTaskError, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Retrying scheduler operation", {
        message: error.message,
        taskId: error.taskId,
      }),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the scoped consumer and pending SQLite commands must recover after a broker outage
    Effect.retry(Schedule.spaced("5 seconds")),
  );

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
    return TaskClock.of({
      ...local,
      interruptedDelivery: recovery,
      invalidate: config ? invalidate : local.invalidate,
      register: Effect.fn("Trogon.register")(function* <E, R>(
        onOccurrence: OnOccurrence<E, R>,
        tasks: Tasks,
      ) {
        if (!config) yield* local.register(onOccurrence, tasks);
        const run = Effect.gen(function* () {
          const nc = yield* Transport.connect({ owner });
          const { sync } = makeReconciler({
            sql,
            owner,
            wire: makeWire(nc, owner),
            changed: tasks.changed,
          });
          if (!config) return yield* sync([]);
          // SQLite retains both desired tasks and unfinished commands across a lost connection.
          yield* invalidate;
          // Command replies can beat the projection. Re-read current intent on a short retry
          // so newly saved timers do not wait for the outage backoff.
          const synchronize = tasks.list.pipe(
            Effect.flatMap(sync),
            Effect.retry({ times: 2, schedule: Schedule.exponential("100 millis") }),
          );
          const reconcile = Queue.take(updates).pipe(
            Effect.andThen(retry(synchronize)),
            Effect.forever,
          );
          return yield* Transport.consume(nc, config, (delivery) =>
            deliver(sql, owner, tasks, onOccurrence, delivery, invalidate),
          ).pipe(Effect.raceFirst(reconcile));
        }).pipe(Effect.provideService(SecretResolver, secrets), Effect.scoped, retry);
        yield* forkParked(run);
      }),
    });
  }),
);

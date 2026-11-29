import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";

import { makeDrainableWorker } from "./DrainableWorker.ts";

const captureErrorLogs = () => {
  const loggedErrors: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, cause }) => {
    if (logLevel === "Error") loggedErrors.push(Cause.squash(cause));
  });
  return { loggedErrors, loggerLayer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("makeDrainableWorker", () => {
  it.effect("logs a failed or defective item and keeps processing later items", () => {
    const { loggedErrors, loggerLayer } = captureErrorLogs();

    return Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];
        const workerFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const worker = yield* makeDrainableWorker((item: string) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(workerFiber, yield* Effect.fiber);
            if (item === "fail") return yield* Effect.fail("typed failure");
            if (item === "die") return yield* Effect.die("defect");
            if (item === "interrupt") return yield* Effect.interrupt;
            processed.push(item);
          }),
        );

        yield* worker.enqueue("fail");
        yield* worker.enqueue("die");
        yield* worker.enqueue("interrupt");
        yield* worker.enqueue("ok");

        yield* Effect.raceFirst(worker.drain, Fiber.await(yield* Deferred.await(workerFiber)));

        expect(processed).toEqual(["ok"]);
        expect(loggedErrors).toEqual(["typed failure", "defect"]);
      }),
    ).pipe(Effect.provide(loggerLayer));
  });

  it.effect("stops quietly when its scope closes during an item", () => {
    const { loggedErrors, loggerLayer } = captureErrorLogs();

    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const processed: string[] = [];
      const workerFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const worker = yield* makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          processed.push(item);
          yield* Deferred.succeed(workerFiber, yield* Effect.fiber);
          return yield* Effect.never;
        }),
      ).pipe(Scope.provide(scope));

      yield* worker.enqueue("block");
      yield* worker.enqueue("later");
      const fiber = yield* Deferred.await(workerFiber);
      yield* Scope.close(scope, Exit.void);

      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(processed).toEqual(["block"]);
      expect(loggedErrors).toEqual([]);

      yield* worker.enqueue("after close");
      const drained = yield* Effect.forkChild(worker.drain, { startImmediately: true });
      expect(drained.pollUnsafe()).toEqual(Exit.void);
      expect(processed).toEqual(["block"]);
    }).pipe(Effect.provide(loggerLayer));
  });

  it.effect("drains after its scope closes on either side of a dequeue", () => {
    const closeAfterCallbacks = Effect.fnUntraced(function* (callbacks: number) {
      const pending: Array<() => void> = [];
      const scheduler = new Scheduler.MixedScheduler("async", (task) => {
        pending.push(task);
        return () => {
          const index = pending.indexOf(task);
          if (index >= 0) pending.splice(index, 1);
        };
      });
      const runCallbacks = (count = Infinity) =>
        Effect.sync(() => {
          for (let i = 0; i < count && pending.length > 0; i++) pending.shift()?.();
        });
      const fork = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.forkChild(effect, { startImmediately: true }).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 20),
        );

      let processed = 0;
      const scope = yield* Scope.make();
      const started = yield* fork(
        makeDrainableWorker((_: string) => Effect.sync(() => processed++)).pipe(
          Scope.provide(scope),
        ),
      );
      yield* runCallbacks();
      const worker = yield* Fiber.join(started);

      yield* fork(worker.enqueue("item"));
      yield* runCallbacks(callbacks);
      const close = yield* fork(Scope.close(scope, Exit.void));
      yield* runCallbacks();
      const drain = yield* fork(worker.drain);
      yield* runCallbacks();
      return { callbacks, processed, close: close.pollUnsafe(), drain: drain.pollUnsafe() };
    });

    return Effect.gen(function* () {
      const processedCounts = new Set<number>();
      for (let callbacks = 0; callbacks < 8; callbacks++) {
        const outcome = yield* closeAfterCallbacks(callbacks);
        expect(outcome).toMatchObject({ callbacks, close: Exit.void, drain: Exit.void });
        processedCounts.add(outcome.processed);
      }
      expect([...processedCounts].sort()).toEqual([0, 1]);
    });
  });

  it.effect("waits for work enqueued during active processing before draining", () =>
    Effect.gen(function* () {
      const processed: string[] = [];
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondStarted = yield* Deferred.make<void>();
      const releaseSecond = yield* Deferred.make<void>();

      const worker = yield* makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          if (item === "first") {
            yield* Deferred.succeed(firstStarted, undefined).pipe(Effect.orDie);
            yield* Deferred.await(releaseFirst);
          }

          if (item === "second") {
            yield* Deferred.succeed(secondStarted, undefined).pipe(Effect.orDie);
            yield* Deferred.await(releaseSecond);
          }

          processed.push(item);
        }),
      );

      yield* worker.enqueue("first");
      yield* Deferred.await(firstStarted);

      const drained = yield* Deferred.make<void>();
      yield* Effect.forkChild(
        worker.drain.pipe(
          Effect.tap(() => Deferred.succeed(drained, undefined).pipe(Effect.orDie)),
        ),
      );

      yield* worker.enqueue("second");
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(secondStarted);

      expect(yield* Deferred.isDone(drained)).toBe(false);

      yield* Deferred.succeed(releaseSecond, undefined);
      yield* Deferred.await(drained);

      expect(processed).toEqual(["first", "second"]);
    }),
  );

  it.effect("processes each item in its own trace, not the creating span's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const traceIds: string[] = [];
        const span = yield* Effect.makeSpan("owner");
        const worker = yield* makeDrainableWorker((_: number) =>
          Effect.currentSpan.pipe(
            Effect.flatMap((current) => Effect.sync(() => traceIds.push(current.traceId))),
            Effect.withSpan("item"),
            Effect.orDie,
          ),
        ).pipe(Effect.withParentSpan(span));

        yield* worker.enqueue(1);
        yield* worker.enqueue(2);
        yield* worker.drain;

        expect(traceIds).toHaveLength(2);
        expect(traceIds).not.toContain(span.traceId);
        expect(traceIds[0]).not.toEqual(traceIds[1]);
      }),
    ),
  );
});

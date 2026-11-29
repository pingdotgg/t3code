import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeBoundedFsCall } from "./boundedFsCall.ts";

// Calls that hang until released, counting how many were actually started.
function makeHangingCalls() {
  const releases: Array<() => void> = [];
  const startWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  const state = { started: 0 };
  const hang = () => {
    state.started++;
    for (const waiter of startWaiters.filter((waiter) => waiter.count <= state.started)) {
      startWaiters.splice(startWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
    return new Promise<string>((resolve) => releases.push(() => resolve("late")));
  };
  const started = (count: number) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (state.started >= count) resolve();
          else startWaiters.push({ count, resolve });
        }),
    );
  const releaseOne = () => releases.shift()?.();
  const releaseAll = () => {
    while (releases.length > 0) releaseOne();
  };
  return { hang, state, started, releaseOne, releaseAll };
}

describe("makeBoundedFsCall", () => {
  it.effect("reports results and failures", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(2);
      const error = new Error("EACCES");

      expect(yield* call(() => Promise.resolve("listing"), "1 second")).toEqual({
        status: "done",
        value: "listing",
      });
      expect(yield* call(() => Promise.reject(error), "1 second")).toEqual({
        status: "failed",
        cause: error,
      });
    }),
  );

  it.effect("reserves a slot before launching, so concurrent calls never exceed the bound", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(2);
      const { hang, state, started, releaseOne, releaseAll } = makeHangingCalls();

      const first = yield* Effect.forkChild(call(hang, "1 minute"));
      yield* started(1);
      const second = yield* Effect.forkChild(call(hang, "1 minute"));
      yield* started(2);
      const third = yield* Effect.forkChild(call(hang, "1 second"));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(third)).toEqual({ status: "busy" });
      expect(state.started).toBe(2);

      releaseOne();
      expect(yield* Fiber.join(first)).toEqual({ status: "done", value: "late" });
      const fourth = yield* Effect.forkChild(call(hang, "1 minute"));
      yield* started(3);
      releaseAll();
      expect(yield* Fiber.join(second)).toEqual({ status: "done", value: "late" });
      expect(yield* Fiber.join(fourth)).toEqual({ status: "done", value: "late" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("hands a released slot to queued calls in arrival order", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(1);
      const held = Promise.withResolvers<string>();
      const launched: string[] = [];
      const run = (name: string) => () => {
        launched.push(name);
        return Promise.resolve(name);
      };

      const holder = yield* Effect.forkChild(
        call(() => held.promise, "1 minute"),
        {
          startImmediately: true,
        },
      );
      const first = yield* Effect.forkChild(call(run("first"), "1 minute"), {
        startImmediately: true,
      });
      const second = yield* Effect.forkChild(call(run("second"), "1 minute"), {
        startImmediately: true,
      });
      expect(launched).toEqual([]);

      held.resolve("holder");
      expect(yield* Fiber.join(holder)).toEqual({ status: "done", value: "holder" });
      expect(yield* Fiber.join(first)).toEqual({ status: "done", value: "first" });
      expect(yield* Fiber.join(second)).toEqual({ status: "done", value: "second" });
      expect(launched).toEqual(["first", "second"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("skips interrupted and timed-out waiters and passes the slot to the next call", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(1);
      const held = Promise.withResolvers<string>();
      const launched: string[] = [];
      const run = (name: string) => () => {
        launched.push(name);
        return Promise.resolve(name);
      };

      const holder = yield* Effect.forkChild(
        call(() => held.promise, "1 minute"),
        {
          startImmediately: true,
        },
      );
      const interrupted = yield* Effect.forkChild(call(run("interrupted"), "1 minute"), {
        startImmediately: true,
      });
      const timedOut = yield* Effect.forkChild(call(run("timed out"), "1 second"), {
        startImmediately: true,
      });
      const next = yield* Effect.forkChild(call(run("next"), "1 minute"), {
        startImmediately: true,
      });

      yield* Fiber.interrupt(interrupted);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(timedOut)).toEqual({ status: "busy" });
      expect(launched).toEqual([]);

      held.resolve("holder");
      expect(yield* Fiber.join(holder)).toEqual({ status: "done", value: "holder" });
      expect(yield* Fiber.join(next)).toEqual({ status: "done", value: "next" });
      expect(yield* call(run("fresh"), "1 minute")).toEqual({ status: "done", value: "fresh" });
      expect(launched).toEqual(["next", "fresh"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("holds a timed-out call's slot until it settles, then hands it to a waiter", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(2);
      const { hang, state, started, releaseOne, releaseAll } = makeHangingCalls();

      const timedOut = yield* Effect.forkChild(call(hang, "1 second"));
      yield* started(1);
      const holder = yield* Effect.forkChild(call(hang, "1 minute"));
      yield* started(2);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(timedOut)).toEqual({ status: "busy" });

      const waiter = yield* Effect.forkChild(call(hang, "1 minute"));
      releaseOne();
      yield* started(3);
      releaseAll();
      expect(yield* Fiber.join(holder)).toEqual({ status: "done", value: "late" });
      expect(yield* Fiber.join(waiter)).toEqual({ status: "done", value: "late" });
      expect(state.started).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("refuses at once while every slot is held by a timed-out call", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(2);
      const { hang, state, releaseAll } = makeHangingCalls();

      const stuck = yield* Effect.forkChild(
        Effect.all([call(hang, "1 second"), call(hang, "1 second")], { concurrency: 2 }),
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(stuck)).toEqual([{ status: "busy" }, { status: "busy" }]);
      expect(yield* call(hang, "1 minute")).toEqual({ status: "busy" });
      expect(state.started).toBe(2);
      releaseAll();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps an interrupted call's slot until its promise settles", () =>
    Effect.gen(function* () {
      const call = makeBoundedFsCall(1);
      const { hang, state, started, releaseAll } = makeHangingCalls();

      const interrupted = yield* Effect.forkChild(call(hang, "1 minute"));
      yield* started(1);
      yield* Fiber.interrupt(interrupted);

      const blocked = yield* Effect.forkChild(call(hang, "1 second"));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(blocked)).toEqual({ status: "busy" });
      expect(state.started).toBe(1);

      const next = yield* Effect.forkChild(call(hang, "1 minute"));
      releaseAll();
      yield* started(2);
      releaseAll();
      expect(yield* Fiber.join(next)).toEqual({ status: "done", value: "late" });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

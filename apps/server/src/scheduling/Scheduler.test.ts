import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerActivation from "../serverActivation.ts";
import * as Scheduler from "./Scheduler.ts";
import * as DueHint from "./DueHint.ts";

it.effect("keeps other sources running after a source defects", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const receipts = yield* Queue.unbounded<string>();
    yield* scheduler.register(
      "broken",
      Queue.offer(receipts, "broken").pipe(Effect.andThen(Effect.die("fixture failure"))),
    );
    yield* scheduler.register("healthy", Queue.offer(receipts, "healthy").pipe(Effect.asVoid));
    for (let tick = 0; tick < 3; tick += 1) {
      if (tick > 0) yield* TestClock.adjust("5 seconds");
      assert.deepEqual([yield* Queue.take(receipts), yield* Queue.take(receipts)].sort(), [
        "broken",
        "healthy",
      ]);
    }
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("does not overlap slow work or hold up another source", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const runs = yield* Ref.make(0);
    const receipts = yield* Queue.unbounded<void>();
    yield* scheduler.register(
      "slow",
      Ref.update(runs, (n) => n + 1).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(release)),
      ),
    );
    yield* scheduler.register("healthy", Queue.offer(receipts, undefined).pipe(Effect.asVoid));
    yield* Deferred.await(started);
    yield* Queue.take(receipts);
    yield* TestClock.adjust("10 seconds");
    yield* Queue.take(receipts);
    yield* Queue.take(receipts);
    assert.equal(yield* Ref.get(runs), 1);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(receipts);
    assert.equal(yield* Ref.get(runs), 2);
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("holds due work and the clock until startup recovery activates the server", () =>
  Effect.gen(function* () {
    const activation = yield* Deferred.make<void>();
    const runs = yield* Ref.make(0);
    const ran = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.register(
        "due",
        Ref.update(runs, (n) => n + 1).pipe(Effect.andThen(Deferred.succeed(ran, undefined))),
      );
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Ref.get(runs), 0);
      yield* Deferred.succeed(activation, undefined);
      yield* Deferred.await(ran);
    }).pipe(
      Effect.provide(Scheduler.layer),
      Effect.provideService(ServerActivation.ServerActivation, Deferred.await(activation)),
    );
    assert.isAtLeast(yield* Ref.get(runs), 1);
  }),
);
it.effect("waits without polling, wakes for mutations and deadlines, and keeps retry timing", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const due = DueHint.make();
    const receipts = yield* Queue.unbounded<number>();
    let next = Infinity;
    let record = true;
    let pause = false;
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* scheduler.register(
      "deadlines",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const version = yield* due.version;
        if (pause) {
          pause = false;
          yield* Deferred.succeed(reading, undefined);
          yield* Deferred.await(release);
        }
        if (record) yield* due.record(version, next, now);
        yield* Queue.offer(receipts, now);
      }),
      due.wait,
    );
    const start = yield* Queue.take(receipts);
    yield* TestClock.adjust("1 hour");
    assert.equal(yield* Queue.size(receipts), 0);
    next = start + 3_600_000 + 1_234;
    yield* due.invalidate;
    assert.equal(yield* Queue.take(receipts), start + 3_600_000);
    record = false;
    yield* TestClock.adjust(1_233);
    assert.equal(yield* Queue.size(receipts), 0);
    next = Infinity;
    yield* TestClock.adjust(1);
    assert.equal(yield* Queue.take(receipts), start + 3_601_234);
    yield* TestClock.adjust(4_999);
    assert.equal(yield* Queue.size(receipts), 0);
    record = true;
    yield* TestClock.adjust(1);
    assert.equal(yield* Queue.take(receipts), start + 3_606_234);
    yield* TestClock.adjust("1 hour");
    assert.equal(yield* Queue.size(receipts), 0);
    pause = true;
    yield* due.invalidate;
    yield* Deferred.await(reading);
    next = start + 7_206_234 + 1_000;
    yield* due.invalidate;
    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Queue.take(receipts), start + 7_206_234);
    assert.equal(yield* Queue.take(receipts), start + 7_206_234);
    yield* TestClock.adjust(999);
    assert.equal(yield* Queue.size(receipts), 0);
    next = Infinity;
    yield* TestClock.adjust(1);
    assert.equal(yield* Queue.take(receipts), start + 7_207_234);
  }).pipe(Effect.provide(Scheduler.layer)),
);

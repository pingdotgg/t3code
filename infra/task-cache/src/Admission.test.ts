import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Admission from "./Admission.ts";

it.effect("serves a read burst above the isolate limit in turn without exceeding it", () =>
  Effect.gen(function* () {
    const admission = yield* Admission.make();
    let active = 0;
    let peak = 0;
    const read = admission.withPermit(
      false,
      Effect.gen(function* () {
        peak = Math.max(peak, ++active);
        yield* Effect.sleep("40 millis");
        active--;
        return "served";
      }),
    );
    const burst = yield* Effect.all(
      Array.from({ length: 24 }, () => read),
      {
        concurrency: "unbounded",
      },
    ).pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(burst)).toEqual(Exit.succeed(Array(24).fill("served")));
    expect(peak).toBe(Admission.defaults.reads);
  }),
);

it.effect("rejects an upload only after its wait budget and releases interrupted uploads", () =>
  Effect.gen(function* () {
    const admission = yield* Admission.make();
    const entered = yield* Deferred.make<void>();
    const holders = yield* Effect.forEach(Array.from({ length: Admission.defaults.stores }), () =>
      admission
        .withPermit(true, Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
        .pipe(Effect.forkChild),
    );
    yield* Deferred.await(entered);
    const waiting = yield* admission
      .withPermit(true, Effect.die("must not run"))
      .pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust(Admission.defaults.storeWaitMs - 1);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(waiting)).toEqual(Exit.fail(new Admission.AdmissionRejected()));
    yield* Fiber.interrupt(holders[0]!);
    expect(yield* admission.withPermit(true, Effect.succeed("restored"))).toBe("restored");
    yield* Fiber.interruptAll(holders);
  }),
);

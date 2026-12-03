import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadpoolWatchdog from "./ThreadpoolWatchdog.ts";

describe("ThreadpoolWatchdog", () => {
  it.effect("exits once a probe has been outstanding past the limit", () =>
    Effect.gen(function* () {
      let exits = 0;
      let probes = 0;
      const fiber = yield* ThreadpoolWatchdog.run({
        probe: () => {
          probes++;
        },
        exit: () => {
          exits++;
        },
      }).pipe(Effect.forkChild);

      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(exits, 0);
      assert.strictEqual(probes, 1);

      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(fiber);
      assert.strictEqual(exits, 1);
      assert.strictEqual(probes, 1);
    }),
  );

  it.effect("keeps running while probes complete", () =>
    Effect.gen(function* () {
      let exits = 0;
      let probes = 0;
      const fiber = yield* ThreadpoolWatchdog.run({
        probe: (done) => {
          probes++;
          done();
        },
        exit: () => {
          exits++;
        },
      }).pipe(Effect.forkChild);

      yield* TestClock.adjust("30 minutes");
      assert.strictEqual(exits, 0);
      assert.isAbove(probes, 50);
      yield* Fiber.interrupt(fiber);
    }),
  );
});

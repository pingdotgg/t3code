import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { followOvertakenReads } from "./overtakenReads.ts";

it.effect(
  "restarts an overtaken read once, then lets it end and reads once more, as apps/web (#66910)",
  () =>
    Effect.gen(function* () {
      // Each restart is a read that runs until the test ends it.
      const reads: Array<Deferred.Deferred<void>> = [];
      let running: Deferred.Deferred<void> | null = null;
      const refresh = yield* followOvertakenReads<string>({
        id: (key) => key,
        reading: () => Effect.sync(() => running !== null),
        ended: () =>
          Effect.suspend(() => (running === null ? Effect.void : Deferred.await(running))),
        restart: () =>
          Effect.sync(() => {
            running = Deferred.makeUnsafe<void>();
            reads.push(running);
          }),
      });
      const end = (read: number) =>
        Effect.gen(function* () {
          running = null;
          yield* Deferred.succeed(reads[read]!, undefined);
          yield* Effect.yieldNow;
        });

      // Nothing running: a change reads at once.
      yield* refresh("diff");
      assert.strictEqual(reads.length, 1);
      // One change does not wait for the read it overtook.
      yield* refresh("diff");
      assert.strictEqual(reads.length, 2);
      // The workspace keeps changing: the restarted read is left to end.
      yield* refresh("diff");
      yield* refresh("diff");
      assert.strictEqual(reads.length, 2);
      yield* end(1);
      assert.strictEqual(reads.length, 3);
      yield* refresh("diff");
      assert.strictEqual(reads.length, 3);
      yield* end(2);
      assert.strictEqual(reads.length, 4);
      // No change since: the read after it ends is the last.
      yield* end(3);
      assert.strictEqual(reads.length, 4);
      yield* refresh("diff");
      assert.strictEqual(reads.length, 5);
    }).pipe(Effect.scoped),
);

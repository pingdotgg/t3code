import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";

// Building the layer reads the database as a server start does.
const restart = Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
  Effect.provide(PendingSettleScripts.layer),
);

describe("PendingSettleScripts", () => {
  it.effect("keeps a queued settle script across restarts until it is settled", () =>
    Effect.gen(function* () {
      const queued = ThreadId.make("queued");
      const started = ThreadId.make("started");
      const resettled = ThreadId.make("resettled");
      const older = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const newer = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
      const pending = yield* restart;
      yield* pending.enqueue(queued, older);
      yield* pending.enqueue(started, older);
      yield* pending.enqueue(resettled, older);
      yield* pending.enqueue(resettled, newer);
      yield* pending.settle(started, older);
      yield* pending.advance(queued, older, 1);
      // A settlement emitted again keeps its progress; a newer one starts over.
      yield* pending.enqueue(queued, older);
      yield* pending.advance(resettled, older, 2);
      // A run for the older settlement must not clear the newer one.
      yield* pending.settle(resettled, older);

      const afterRestart = yield* restart;
      assert.deepEqual(
        afterRestart.unstarted.map((script) => [
          script.threadId,
          DateTime.formatIso(script.settledAt),
        ]),
        [
          [queued, DateTime.formatIso(older)],
          [resettled, DateTime.formatIso(newer)],
        ],
      );
      assert.isTrue(afterRestart.has(queued));
      assert.isFalse(afterRestart.has(started));
      assert.strictEqual(afterRestart.nextIndex(queued, older), 1);
      assert.strictEqual(afterRestart.nextIndex(resettled, newer), 0);

      // A run that ends without starting the script keeps the worktree until a run settles it.
      yield* afterRestart.track(queued)(Effect.void);
      assert.isTrue(afterRestart.has(queued));
      yield* afterRestart.settle(queued, older);
      assert.isFalse(afterRestart.has(queued));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

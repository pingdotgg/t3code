import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";

// Building the layer reads the database as a server start does.
const restart = Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
  Effect.provide(PendingSettleScripts.layer),
);

describe("PendingSettleScripts", () => {
  it.effect("continues protecting a worktree when the durable dequeue fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("dequeue-failed");
      const settledAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO pending_settle_scripts (thread_id, settled_at)
        VALUES (${threadId}, ${DateTime.formatIso(settledAt)})`;
      const pending = yield* restart;
      yield* sql`
        CREATE TRIGGER reject_dequeue BEFORE DELETE ON pending_settle_scripts
        BEGIN SELECT RAISE(ABORT, 'dequeue failed'); END
      `;
      yield* pending.settle(threadId, settledAt);
      assert.isTrue(yield* pending.isPersisted(threadId));
      assert.isTrue(pending.isQueued(threadId, settledAt));
      assert.isTrue(pending.has(threadId));

      yield* sql`DROP TRIGGER reject_dequeue`;
      yield* pending.settle(threadId, settledAt);
      assert.isFalse(yield* pending.isPersisted(threadId));
      assert.isFalse(pending.has(threadId));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps a queued settle script across restarts until it is settled", () =>
    Effect.gen(function* () {
      const queued = ThreadId.make("queued");
      const started = ThreadId.make("started");
      const resettled = ThreadId.make("resettled");
      const older = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const newer = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
      const sql = yield* SqlClient.SqlClient;
      // The settlement's projection write queues it, as `thread.settled` does.
      const settle = (threadId: ThreadId, settledAt: DateTime.Utc) => sql`
        INSERT INTO pending_settle_scripts (thread_id, settled_at)
        VALUES (${threadId}, ${DateTime.formatIso(settledAt)})
        ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
      `;
      const pending = yield* restart;
      for (const threadId of [queued, started, resettled]) {
        yield* settle(threadId, older);
        assert.isTrue(yield* pending.enqueue(threadId, older));
      }
      yield* settle(resettled, newer);
      assert.isTrue(yield* pending.enqueue(resettled, newer));
      // A move deleted the row before its settlement was handled: it must not be queued again.
      const moved = ThreadId.make("moved");
      assert.isFalse(yield* pending.enqueue(moved, older));
      assert.isFalse(pending.has(moved));
      yield* pending.settle(started, older);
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
      assert.isTrue(afterRestart.isQueued(resettled, newer));
      assert.isFalse(afterRestart.isQueued(resettled, older));

      // A run that ends without starting the script keeps the worktree until a run settles it.
      yield* afterRestart.track(queued)(Effect.void);
      assert.isTrue(afterRestart.has(queued));
      yield* afterRestart.settle(queued, older);
      assert.isFalse(afterRestart.has(queued));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

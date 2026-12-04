import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";

const SETTLED_AT = "2026-01-02T00:00:00.000Z";

const insertThread = Effect.fn(function* (
  id: string,
  payload: {
    readonly settledOverride?: "settled" | "active" | null;
    readonly settledAt?: string | null;
    readonly worktreePath?: string | null;
  },
  deletedAt: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES (
      ${id}, 'project', ${id}, 'codex', 'full-access', 'default',
      ${SETTLED_AT}, ${SETTLED_AT}, ${deletedAt}, ${JSON.stringify(payload)}
    )
  `;
});

// Building the layer reads the database as a server start does.
const restart = Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
  Effect.provide(PendingSettleScripts.layer),
);

describe("PendingSettleScripts", () => {
  it.effect("keeps a settlement pending across restarts until its script starts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worktree = { settledOverride: "settled", worktreePath: "/worktrees/a" } as const;
      yield* insertThread("queued", { ...worktree, settledAt: SETTLED_AT });
      yield* insertThread("started", { ...worktree, settledAt: SETTLED_AT });
      yield* insertThread("resettled", { ...worktree, settledAt: "2026-01-03T00:00:00.000Z" });
      yield* insertThread("no-worktree", { settledOverride: "settled", settledAt: SETTLED_AT });
      yield* insertThread("active", { ...worktree, settledOverride: "active", settledAt: null });
      yield* insertThread("deleted", { ...worktree, settledAt: SETTLED_AT }, SETTLED_AT);
      // The same instant written in another format still counts as this settlement's run.
      yield* sql`
        INSERT INTO settle_script_runs (thread_id, settled_at)
        VALUES ('started', '2026-01-02T00:00:00Z'), ('resettled', ${SETTLED_AT})
      `;

      const pending = yield* restart;
      assert.deepEqual(pending.unstarted, [ThreadId.make("queued"), ThreadId.make("resettled")]);
      assert.isTrue(pending.has(ThreadId.make("queued")));
      assert.isFalse(pending.has(ThreadId.make("started")));

      yield* pending.track(ThreadId.make("queued"))(Effect.void);
      assert.isFalse(pending.has(ThreadId.make("queued")));
      assert.deepEqual((yield* restart).unstarted, pending.unstarted);

      const queuedAt = DateTime.makeUnsafe(SETTLED_AT);
      assert.isFalse(yield* pending.hasStarted(ThreadId.make("queued"), queuedAt));
      yield* pending.markStarted(ThreadId.make("queued"), queuedAt);
      assert.isTrue(yield* pending.hasStarted(ThreadId.make("queued"), queuedAt));
      assert.deepEqual((yield* restart).unstarted, [ThreadId.make("resettled")]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("keeps a newer settlement pending when an older run is recorded late", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("reopened");
      const older = DateTime.makeUnsafe(SETTLED_AT);
      const newer = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
      yield* insertThread(threadId, {
        settledOverride: "settled",
        settledAt: DateTime.formatIso(newer),
        worktreePath: "/worktrees/reopened",
      });
      const pending = yield* restart;
      yield* pending.markStarted(threadId, newer);
      yield* pending.markStarted(threadId, older);
      assert.isTrue(yield* pending.hasStarted(threadId, newer));
      assert.isFalse(yield* pending.hasStarted(threadId, older));
      assert.deepEqual((yield* restart).unstarted, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

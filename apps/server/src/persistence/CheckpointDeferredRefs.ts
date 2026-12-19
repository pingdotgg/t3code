import { CheckpointScopeId, NonNegativeInt, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type PersistenceSqlError, toPersistenceSqlError } from "./Errors.ts";

/**
 * A repository scope's ordinals after `sourceOrdinal`, up to `lastOrdinal`, hold what the ref of
 * `sourceOrdinal` holds and have no ref of their own: the turns between left the folder alone.
 */
export const CheckpointDeferredRef = Schema.Struct({
  scopeId: CheckpointScopeId,
  threadId: ThreadId,
  sourceOrdinal: NonNegativeInt,
  lastOrdinal: NonNegativeInt,
});
export type CheckpointDeferredRef = typeof CheckpointDeferredRef.Type;

// Kept with the events a later turn's capture is queued by, so a restart that still has that
// capture has this too. A file beside the repository could be lost on its own.
export class CheckpointDeferredRefs extends Context.Service<
  CheckpointDeferredRefs,
  {
    readonly get: (
      scopeId: CheckpointScopeId,
    ) => Effect.Effect<Option.Option<CheckpointDeferredRef>, PersistenceSqlError>;
    readonly set: (record: CheckpointDeferredRef) => Effect.Effect<void, PersistenceSqlError>;
    readonly remove: (scopeId: CheckpointScopeId) => Effect.Effect<void, PersistenceSqlError>;
  }
>()("t3/persistence/CheckpointDeferredRefs") {}

export const layer = Layer.effect(
  CheckpointDeferredRefs,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const find = SqlSchema.findOneOption({
      Request: CheckpointScopeId,
      Result: CheckpointDeferredRef,
      execute: (scopeId) => sql`
        SELECT
          scope_id AS "scopeId",
          thread_id AS "threadId",
          source_ordinal AS "sourceOrdinal",
          last_ordinal AS "lastOrdinal"
        FROM orchestration_v2_checkpoint_deferred_refs
        WHERE scope_id = ${scopeId}
      `,
    });
    return CheckpointDeferredRefs.of({
      get: Effect.fn("CheckpointDeferredRefs.get")(function (scopeId) {
        return find(scopeId).pipe(
          Effect.mapError(toPersistenceSqlError("CheckpointDeferredRefs.get")),
        );
      }),
      set: Effect.fn("CheckpointDeferredRefs.set")(function (record) {
        return sql`
          INSERT INTO orchestration_v2_checkpoint_deferred_refs
            (scope_id, thread_id, source_ordinal, last_ordinal)
          VALUES
            (${record.scopeId}, ${record.threadId}, ${record.sourceOrdinal}, ${record.lastOrdinal})
          ON CONFLICT (scope_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            source_ordinal = excluded.source_ordinal,
            last_ordinal = excluded.last_ordinal
        `.pipe(Effect.asVoid, Effect.mapError(toPersistenceSqlError("CheckpointDeferredRefs.set")));
      }),
      remove: Effect.fn("CheckpointDeferredRefs.remove")(function (scopeId) {
        return sql`
          DELETE FROM orchestration_v2_checkpoint_deferred_refs WHERE scope_id = ${scopeId}
        `.pipe(
          Effect.asVoid,
          Effect.mapError(toPersistenceSqlError("CheckpointDeferredRefs.remove")),
        );
      }),
    });
  }),
);

/** For tests of the checkpoint service that run without a database. */
export const layerMemory = Layer.sync(CheckpointDeferredRefs, () => {
  const records = new Map<CheckpointScopeId, CheckpointDeferredRef>();
  return CheckpointDeferredRefs.of({
    get: Effect.fn("CheckpointDeferredRefs.get")(function (scopeId) {
      return Effect.sync(() => Option.fromNullishOr(records.get(scopeId)));
    }),
    set: Effect.fn("CheckpointDeferredRefs.set")(function (record) {
      return Effect.sync(() => void records.set(record.scopeId, record));
    }),
    remove: Effect.fn("CheckpointDeferredRefs.remove")(function (scopeId) {
      return Effect.sync(() => void records.delete(scopeId));
    }),
  });
});

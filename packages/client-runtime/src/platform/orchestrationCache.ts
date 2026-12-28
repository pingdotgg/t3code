import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadProjectionJson,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// 3 can hold rows whose thread `group` an older decoder dropped; replay never resends it.
export const ORCHESTRATION_CACHE_SCHEMA_VERSION = 4 as const;
// Older caches may contain human turns that bypassed server history budgets.
// 7 can hold deferred-turn folds, which a client that reads only 5 would open as work-only folds.
export const ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION = 7 as const;

/**
 * The server snapshot the cached rows descend from. Written only for rows that have one, so a
 * cache from before it existed decodes and never resumes.
 */
export const ShellCacheOrigin = Schema.Struct({
  serverVersion: Schema.String,
  databaseMigration: Schema.NullOr(Schema.Int),
  omitIdleSubagents: Schema.Boolean,
  omitOlderSettled: Schema.Boolean,
  /** Epoch milliseconds of that snapshot; replay does not renew it. */
  snapshotAt: Schema.Number,
});
export type ShellCacheOrigin = typeof ShellCacheOrigin.Type;

export const StoredOrchestrationShellSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(ORCHESTRATION_CACHE_SCHEMA_VERSION),
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshotJson,
  origin: Schema.optionalKey(ShellCacheOrigin),
});

/**
 * A thread as saved, with the turn item types its writers dropped as unknown since its last
 * snapshot. The items are behind the saved cursor, so replay does not bring them back. A stored
 * copy without the list was written before skips were recorded and reads as unchecked.
 */
export type SavedThreadSnapshot = OrchestrationV2ThreadDetailSnapshot & {
  readonly skippedItemTypes?: ReadonlyArray<string>;
};

export const StoredOrchestrationThreadSnapshot = Schema.Struct({
  // 5 predates deferred-turn folds, so it still reads.
  schemaVersion: Schema.Literals([5, ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION]),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snapshot: OrchestrationV2ThreadDetailSnapshot.mapFields((fields) => ({
    ...fields,
    projection: OrchestrationV2ThreadProjectionJson,
    skippedItemTypes: Schema.optionalKey(Schema.Array(Schema.String)),
  })),
});

export function decodeOrDiscardOrchestrationCache<A, E, R, E2, R2>(
  decode: Effect.Effect<Option.Option<A>, E, R>,
  discard: Effect.Effect<void, E2, R2>,
) {
  return decode.pipe(Effect.catch(() => discard.pipe(Effect.as(Option.none<A>()))));
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// 3 can hold rows whose thread `group` an older decoder dropped; replay never resends it.
export const ORCHESTRATION_CACHE_SCHEMA_VERSION = 4 as const;
// Older caches may contain human turns that bypassed server history budgets.
// 7 can hold deferred-turn folds, which a client that reads only 5 would open as work-only folds.
export const ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION = 7 as const;
export const KNOWN_TURN_ITEM_TYPES: ReadonlyArray<string> = OrchestrationV2TurnItem.members.map(
  (member) => member.fields.type.literal,
);
/** Never add to this: the types every client knew that saved copies without `turnItemTypes`. */
export const UNLISTED_WRITER_TURN_ITEM_TYPES: ReadonlyArray<string> = [
  "approval_request",
  "assistant_message",
  "checkpoint",
  "command_execution",
  "compaction",
  "dynamic_tool",
  "error",
  "file_change",
  "file_search",
  "fork",
  "handoff",
  "notification",
  "proposed_plan",
  "reasoning",
  "run_interrupt_request",
  "run_interrupt_result",
  "subagent",
  "system_notice",
  "thread_created",
  "todo_list",
  "user_input_request",
  "user_message",
  "web_search",
];

export type CachedThreadSnapshot = OrchestrationV2ThreadDetailSnapshot & {
  /** Types this client knows but the copy may lack: its writer skipped them, past the cursor. */
  readonly missedTurnItemTypes?: ReadonlyArray<string> | undefined;
};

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

export const StoredOrchestrationThreadSnapshot = Schema.Struct({
  // 5 predates deferred-turn folds, so it still reads.
  schemaVersion: Schema.Literals([5, ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION]),
  // The writer skipped items of any other type. Absent in copies from older clients.
  turnItemTypes: Schema.optionalKey(Schema.Array(Schema.String)),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snapshot: OrchestrationV2ThreadDetailSnapshot.mapFields((fields) => ({
    ...fields,
    projection: OrchestrationV2ThreadProjectionJson,
  })),
});

export function decodeOrDiscardOrchestrationCache<A, E, R, E2, R2>(
  decode: Effect.Effect<Option.Option<A>, E, R>,
  discard: Effect.Effect<void, E2, R2>,
) {
  return decode.pipe(Effect.catch(() => discard.pipe(Effect.as(Option.none<A>()))));
}

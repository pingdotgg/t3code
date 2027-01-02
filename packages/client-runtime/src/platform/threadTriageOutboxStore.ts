import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeOutboxStore,
  memoryOutbox,
  type OutboxModify,
  type OutboxStoreShape,
} from "./outboxStore.ts";

export const PendingThreadTriage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("settle") }),
    Schema.Struct({ type: Schema.Literal("snooze"), snoozedUntil: Schema.String }),
  ]),
  queuedAt: Schema.DateTimeUtcFromString,
  /** The thread as the user saw it; if it shows otherwise on reconnect, the change is dropped. */
  seen: Schema.String,
  /** Persisted before replay sends the entry so undo cannot assume it never reached the server. */
  attempted: Schema.optionalKey(Schema.Boolean),
});
export type PendingThreadTriage = typeof PendingThreadTriage.Type;
export type PendingThreadTriages = ReadonlyArray<PendingThreadTriage>;

export class ThreadTriageOutboxStorageError extends Schema.TaggedError<ThreadTriageOutboxStorageError>()(
  "ThreadTriageOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the change for later sync.";
  }
}

/** Settle and snooze taken while an environment is offline. */
export type ThreadTriageOutboxStoreShape = OutboxStoreShape<
  PendingThreadTriage,
  ThreadTriageOutboxStorageError
>;

/** `changes` defaults to none, for a store with one writer. */
export const makeThreadTriageOutboxStore = (
  modify: OutboxModify<ThreadTriageOutboxStorageError>,
  changes: Stream.Stream<void> = Stream.empty,
): ThreadTriageOutboxStoreShape => makeOutboxStore(PendingThreadTriage, modify, changes);

export class ThreadTriageOutboxStore extends Context.Reference<ThreadTriageOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadTriageOutboxStore",
  { defaultValue: () => makeThreadTriageOutboxStore(memoryOutbox()) },
) {}

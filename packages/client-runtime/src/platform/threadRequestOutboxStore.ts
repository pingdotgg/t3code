import {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeOutboxStore,
  memoryOutbox,
  type OutboxModify,
  type OutboxStoreShape,
} from "./outboxStore.ts";

export const PendingThreadRequestResponse = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  commandId: CommandId,
  action: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("user-input.respond"),
      answers: ProviderUserInputAnswers,
      modelSelection: Schema.optionalKey(ModelSelection),
    }),
    Schema.Struct({ type: Schema.Literal("user-input.dismiss") }),
    Schema.Struct({
      type: Schema.Literal("approval.respond"),
      decision: ProviderApprovalDecision,
    }),
  ]),
  /** The server may have received it, so it can no longer be cancelled on the device. */
  attempted: Schema.Boolean,
});
export type PendingThreadRequestResponse = typeof PendingThreadRequestResponse.Type;
export type PendingThreadRequestResponses = ReadonlyArray<PendingThreadRequestResponse>;

export class ThreadRequestOutboxStorageError extends Schema.TaggedError<ThreadRequestOutboxStorageError>()(
  "ThreadRequestOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the response for later sync.";
  }
}

/** Answers, dismissals and approval decisions given while an environment is offline. */
export type ThreadRequestOutboxStoreShape = OutboxStoreShape<
  PendingThreadRequestResponse,
  ThreadRequestOutboxStorageError
>;

/** `changes` defaults to none, for a store with one writer. */
export const makeThreadRequestOutboxStore = (
  modify: OutboxModify<ThreadRequestOutboxStorageError>,
  changes: Stream.Stream<void> = Stream.empty,
): ThreadRequestOutboxStoreShape => makeOutboxStore(PendingThreadRequestResponse, modify, changes);

export class ThreadRequestOutboxStore extends Context.Reference<ThreadRequestOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadRequestOutboxStore",
  { defaultValue: () => makeThreadRequestOutboxStore(memoryOutbox()) },
) {}

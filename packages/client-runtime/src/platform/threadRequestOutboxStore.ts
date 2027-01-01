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
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export const PendingThreadRequestAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("user-input.respond"),
    answers: ProviderUserInputAnswers,
    modelSelection: Schema.optionalKey(ModelSelection),
    attachmentsByQuestionId: Schema.optionalKey(UserInputAttachments),
  }),
  Schema.Struct({
    type: Schema.Literal("user-input.dismiss"),
  }),
  Schema.Struct({
    type: Schema.Literal("approval.respond"),
    decision: ProviderApprovalDecision,
    feedback: Schema.optionalKey(Schema.String),
  }),
]);
export type PendingThreadRequestAction = typeof PendingThreadRequestAction.Type;

export const PendingThreadRequestResponse = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  commandId: CommandId,
  action: PendingThreadRequestAction,
  queuedAt: Schema.DateTimeUtcFromString,
  /** Persisted before wire dispatch so local cancel cannot assume the server never received it. */
  attempted: Schema.optionalKey(Schema.Boolean),
});
export type PendingThreadRequestResponse = typeof PendingThreadRequestResponse.Type;
export type PendingThreadRequestResponses = ReadonlyArray<PendingThreadRequestResponse>;

const Stored = Schema.fromJsonString(
  Schema.Struct({ entries: Schema.Array(PendingThreadRequestResponse) }),
);
const decodeStored = Schema.decodeUnknownExit(Stored);
const encodeStored = Schema.encodeSync(Stored);

export class ThreadRequestOutboxStorageError extends Schema.TaggedError<ThreadRequestOutboxStorageError>()(
  "ThreadRequestOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the response for later sync.";
  }
}

/**
 * Responses to pending runtime requests (questions, dismissals, approvals) submitted while an
 * environment is offline, kept apart from the environment cache so clearing cache keeps them.
 */
export interface ThreadRequestOutboxStoreShape {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: PendingThreadRequestResponses) => PendingThreadRequestResponses,
  ) => Effect.Effect<PendingThreadRequestResponses, ThreadRequestOutboxStorageError>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, ThreadRequestOutboxStorageError>;
  /** Emits when another writer, such as another tab, changed what is stored. */
  readonly changes: Stream.Stream<void>;
}

/**
 * `modify` replaces the stored text with `next(stored)`, or keeps it when that is null. Text that
 * no longer decodes reads as empty. `changes` defaults to none, for a store with one writer.
 */
export function makeThreadRequestOutboxStore(
  modify: (
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void, ThreadRequestOutboxStorageError>,
  changes: Stream.Stream<void> = Stream.empty,
): ThreadRequestOutboxStoreShape {
  const lock = Semaphore.makeUnsafe(1);
  const update: ThreadRequestOutboxStoreShape["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: PendingThreadRequestResponses = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    changes,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((entry) => entry.environmentId === environmentId)
          ? stored.filter((entry) => entry.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}

export class ThreadRequestOutboxStore extends Context.Reference<ThreadRequestOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadRequestOutboxStore",
  {
    defaultValue: () => {
      let value: string | null = null;
      return makeThreadRequestOutboxStore((next) =>
        Effect.sync(() => {
          value = next(value) ?? value;
        }),
      );
    },
  },
) {}

import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ThreadId } from "./baseSchemas.ts";

export const ThreadTimerState = Schema.Struct({
  threadId: ThreadId,
  startEpochMs: Schema.Number,
  deadlineEpochMs: Schema.Number,
  budgetSeconds: NonNegativeInt,
  label: Schema.NullOr(Schema.String),
  pausedRemainingSeconds: Schema.NullOr(NonNegativeInt),
  expiredNotifiedAtMs: Schema.NullOr(Schema.Number),
  updatedAtMs: Schema.Number,
});
export type ThreadTimerState = typeof ThreadTimerState.Type;

export const ThreadTimerSnapshot = Schema.Struct({
  timers: Schema.Array(ThreadTimerState),
});
export type ThreadTimerSnapshot = typeof ThreadTimerSnapshot.Type;

export const ThreadTimerMutateInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    threadId: ThreadId,
    budgetSeconds: PositiveInt,
    label: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    action: Schema.Literal("extend"),
    threadId: ThreadId,
    deltaSeconds: PositiveInt,
  }),
  Schema.Struct({
    action: Schema.Literal("pause"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("resume"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("clear"),
    threadId: ThreadId,
  }),
]);
export type ThreadTimerMutateInput = typeof ThreadTimerMutateInput.Type;

export const ThreadTimerMutateResult = Schema.Struct({
  timer: Schema.NullOr(ThreadTimerState),
});
export type ThreadTimerMutateResult = typeof ThreadTimerMutateResult.Type;

export class ThreadTimerRpcError extends Schema.TaggedError<ThreadTimerRpcError>()(
  "ThreadTimerRpcError",
  {
    operation: Schema.Literals(["subscribe", "mutate"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Thread timer ${this.operation} failed.`;
  }
}

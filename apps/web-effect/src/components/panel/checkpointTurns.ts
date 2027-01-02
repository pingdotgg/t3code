import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** One checkpointed turn, as apps/web's diff scope menu lists them. */
export const CheckpointTurn = Schema.Struct({
  count: Schema.Number,
  completedAt: Schema.String,
  /** The run the turn checkpointed, by which apps/web's Diff keeps a selected turn. */
  runId: Schema.optional(Schema.String),
});
export type CheckpointTurn = typeof CheckpointTurn.Type;

/** Every checkpointed turn of the thread, newest first; a paged timeline doesn't limit them. */
export const turnsFromCheckpoints = (
  checkpoints: Parameters<typeof deriveThreadCheckpointSummaries>[0]["checkpoints"],
): ReadonlyArray<CheckpointTurn> => {
  // The assistant message ids need the messages; the scope menu doesn't use them.
  const byCount = new Map<number, CheckpointTurn>();
  for (const summary of deriveThreadCheckpointSummaries({ checkpoints, messages: [] })) {
    byCount.set(summary.checkpointTurnCount, {
      count: summary.checkpointTurnCount,
      completedAt: summary.completedAt,
      runId: summary.runId,
    });
  }
  return [...byCount.values()].toSorted((left, right) => right.count - left.count);
};

const sameTurns = (left: ReadonlyArray<CheckpointTurn>, right: ReadonlyArray<CheckpointTurn>) =>
  left.length === right.length &&
  left.every(
    (turn, index) =>
      turn.count === right[index]?.count &&
      turn.completedAt === right[index]?.completedAt &&
      turn.runId === right[index]?.runId,
  );

/**
 * The thread's checkpointed turns from client-runtime's thread state, re-derived only when its
 * checkpoints change. Empty where the environment's thread state isn't available (play tests).
 */
export const checkpointTurns = (environmentId: EnvironmentId, threadId: ThreadId) =>
  Stream.unwrap(
    Effect.map(Effect.serviceOption(EnvironmentThreads.EnvironmentThreads), (threads) =>
      Option.match(threads, {
        onNone: () => Stream.empty,
        onSome: (service) =>
          service.changes({ environmentId, threadId }).pipe(
            Stream.map((state) => Option.getOrNull(state.data)?.checkpoints ?? null),
            Stream.filter((checkpoints) => checkpoints !== null),
            Stream.changesWith((left, right) => left === right),
            Stream.map(turnsFromCheckpoints),
            Stream.changesWith(sameTurns),
          ),
      }),
    ),
  );

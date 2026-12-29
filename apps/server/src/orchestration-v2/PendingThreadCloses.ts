import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

type ClosesAfter = (runId: RunId) => Effect.Effect<boolean>;

/**
 * Threads whose own agent asked to settle or archive them once the turn ends. The close is a
 * separate command after the run, so a run that ends asks here whether one follows it: clients
 * alert on the completed run before they can see the close.
 */
export class PendingThreadCloses extends Context.Service<
  PendingThreadCloses,
  {
    readonly track: (
      threadId: ThreadId,
      closesAfter: ClosesAfter,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Whether the thread closes once this run has ended. */
    readonly closesAfter: (threadId: ThreadId, runId: RunId) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/PendingThreadCloses") {}

export const layer = Layer.sync(PendingThreadCloses, () => {
  const pending = new Map<ThreadId, ClosesAfter>();
  return PendingThreadCloses.of({
    track: Effect.fn("PendingThreadCloses.track")(function* (threadId, closesAfter) {
      yield* Effect.acquireRelease(
        Effect.sync(() => pending.set(threadId, closesAfter)),
        () =>
          Effect.sync(() => {
            if (pending.get(threadId) === closesAfter) pending.delete(threadId);
          }),
      );
    }),
    closesAfter: Effect.fn("PendingThreadCloses.closesAfter")(function* (threadId, runId) {
      const closesAfter = pending.get(threadId);
      return closesAfter === undefined ? false : yield* closesAfter(runId);
    }),
  });
});

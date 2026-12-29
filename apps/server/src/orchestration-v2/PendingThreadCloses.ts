import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

/**
 * Threads whose own agent asked to settle or archive them once the turn ends. The close is a
 * separate command after the run, so a run that ends asks here whether one follows it: clients
 * alert on the completed run before they can see the close. The answer is kept current in the
 * background, so the end of a turn never waits for it.
 */
export class PendingThreadCloses extends Context.Service<
  PendingThreadCloses,
  {
    /** Tracks a request until the scope closes; the returned function records whether it still stands. */
    readonly track: (
      threadId: ThreadId,
    ) => Effect.Effect<(stands: boolean) => void, never, Scope.Scope>;
    readonly has: (threadId: ThreadId) => boolean;
  }
>()("t3/orchestration-v2/PendingThreadCloses") {}

export const layer = Layer.sync(PendingThreadCloses, () => {
  const pending = new Map<ThreadId, { stands: boolean }>();
  return PendingThreadCloses.of({
    track: Effect.fn("PendingThreadCloses.track")(function* (threadId) {
      const request = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const request = { stands: false };
          pending.set(threadId, request);
          return request;
        }),
        (request) =>
          Effect.sync(() => {
            if (pending.get(threadId) === request) pending.delete(threadId);
          }),
      );
      return (stands) => {
        request.stands = stands;
      };
    }),
    has: (threadId) => pending.get(threadId)?.stands === true,
  });
});

import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Schedule from "effect/Schedule";

// Every client already scopes a detail subscription to the conversation it is viewing.
// Share one read loop across viewers and stop it as soon as the last subscription closes.
export const makeCodexHistoryWatcher = Effect.fn("CodexHistorySync.makeWatcher")(function* <E>(
  sync: (threadId: ThreadId) => Effect.Effect<void, E>,
) {
  const watches = yield* RcMap.make({
    lookup: (threadId: ThreadId) =>
      sync(threadId).pipe(
        Effect.catch((cause) => Effect.logDebug("Codex history read failed", { threadId, cause })),
        Effect.repeat(Schedule.spaced("15 seconds")),
        Effect.forkScoped,
      ),
  });
  return (threadId: ThreadId) => RcMap.get(watches, threadId).pipe(Effect.asVoid);
});

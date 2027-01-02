import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { delayedStatus } from "../lib/delayedStatus.ts";
import { Environments } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

const ThreadSyncStatus = Schema.NullOr(
  Schema.Struct({
    phase: Schema.Literals(["loading", "syncing", "failed"]),
    loadError: Schema.NullOr(Schema.String),
  }),
);

/**
 * The sync line apps/web draws at the end of a thread's timeline: held back a moment so a quick
 * sync never flashes, and silent while the environment is disconnected (its banner says so).
 */
export class LiveThreadSyncPhase extends Query.StreamService<LiveThreadSyncPhase>()(
  "thread/LiveThreadSyncPhase",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: ThreadSyncStatus,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments;
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) => {
        // An environment the registry doesn't list reads as available, as apps/web's.
        const available = environments.entries.pipe(
          Stream.map((entries) => {
            const entry = entries.find((candidate) => candidate.environmentId === environmentId);
            return entry === undefined || entry.phase === "connected";
          }),
          Stream.changes,
        );
        const phase = route
          .stream(
            environmentId,
            Stream.unwrap(Effect.map(ThreadApi, (api) => api.syncPhase(threadId))),
          )
          // A failed read has no line of its own; the thread's error says why.
          .pipe(Stream.catch(() => Stream.make(null)));
        return delayedStatus(
          Stream.zipLatest(phase, available).pipe(
            Stream.map(([value, reachable]) => (reachable ? value : null)),
          ),
        );
      };
    }),
  );
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ThreadDetail } from "../model.ts";
import { LinkedThreadsApi, linkedThreadState } from "../services/LinkedThreadsApi.ts";
import { LinkedThreadViews, linkedThreadViewKey } from "../services/LinkedThreadViews.ts";
import { environmentRouter } from "./environment.ts";

const LinkedThreadArgs = {
  environmentId: EnvironmentId,
  linkedEnvironmentId: EnvironmentId,
  threadId: ThreadId,
};

/**
 * A linked environment's thread, read through the environment that links it, for as long as a
 * view shows it (apps/web's thread-view stream, idle TTL 0). It carries on from what the read
 * last showed and keeps what it shows in `LinkedThreadViews`; `error` says why it stopped.
 */
export class LiveLinkedThread extends Query.StreamService<LiveLinkedThread>()(
  "thread/LiveLinkedThread",
  {
    args: LinkedThreadArgs,
    success: Schema.Struct({ error: Schema.Unknown }),
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<LinkedThreadsApi>();
      const views = yield* LinkedThreadViews;
      return (args) =>
        views
          .follow(linkedThreadViewKey(args), (previous) =>
            route.stream(
              args.environmentId,
              Stream.unwrap(
                Effect.map(LinkedThreadsApi, (api) =>
                  api.follow({
                    linkedEnvironmentId: args.linkedEnvironmentId,
                    threadId: args.threadId,
                    previous,
                  }),
                ),
              ),
            ),
          )
          .pipe(
            Stream.map((view) => ({ error: view.error })),
            Stream.catchCause((cause) => Stream.succeed({ error: cause })),
          );
    }),
  );
}

/**
 * What a linked thread's view last showed (apps/web's `lastThreadView`): kept while a view of
 * the thread is mounted, shown or not, and five minutes after.
 */
export class LiveLinkedThreadKept extends Query.StreamService<LiveLinkedThreadKept>()(
  "thread/LiveLinkedThreadKept",
  {
    args: LinkedThreadArgs,
    success: Schema.Struct({
      detail: Schema.NullOr(ThreadDetail),
      working: Schema.Boolean,
      error: Schema.Unknown,
    }),
    // `LinkedThreadViews` keeps the view for the five minutes.
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const views = yield* LinkedThreadViews;
      return (args) => views.changes(linkedThreadViewKey(args)).pipe(Stream.map(linkedThreadState));
    }),
  );
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { snapshotFromDetail, ThreadSnapshot } from "../domain/thread/timeline.ts";
import { T3Server, T3ServerRequestError } from "../services/T3Server.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One thread's timeline as it streams in. Servers without rich snapshots send the thread's
 * detail instead, projected to the same shape.
 */
export class LiveThreadSnapshot extends Query.StreamService<LiveThreadSnapshot>()(
  "thread/LiveThreadSnapshot",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: ThreadSnapshot,
    error: T3ServerRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi | T3Server>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const api = yield* ThreadApi;
              const server = yield* T3Server;
              return api.snapshots
                ? api.snapshots(threadId)
                : server.threadStream(threadId).pipe(Stream.map(snapshotFromDetail));
            }),
          ),
        );
    }),
  );
}

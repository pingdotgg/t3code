import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ThreadFacts } from "../domain/thread/detailsData.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** The details card's usage inputs, merge back, session and changed repositories for a thread. */
export class LiveThreadFacts extends Query.StreamService<LiveThreadFacts>()(
  "thread/LiveThreadFacts",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: ThreadFacts,
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.threadFacts(threadId))),
        );
    }),
  );
}

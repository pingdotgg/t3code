import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ThreadRelations } from "../domain/thread/detailsData.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** A thread's pull request links, issues and lineage, from the projection its stream builds. */
export class LiveThreadRelations extends Query.StreamService<LiveThreadRelations>()(
  "thread/LiveThreadRelations",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: ThreadRelations,
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.threadRelations(threadId))),
        );
    }),
  );
}

import { EnvironmentId, OrchestrationV2ProviderGoal, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** The thread's provider goal, for the goal line at the end of its timeline. */
export class LiveThreadGoal extends Query.StreamService<LiveThreadGoal>()("thread/LiveThreadGoal", {
  args: { environmentId: EnvironmentId, threadId: ThreadId },
  success: Schema.NullOr(OrchestrationV2ProviderGoal),
  error: ClientError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.goal(threadId))),
        );
    }),
  );
}

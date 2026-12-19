import { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A thread's subagent rows. A workflow thread reads its parent's, where the workflow's
 * coordinator row lives (apps/web ChatView's quiet parent projection).
 */
export class LiveThreadSubagents extends Query.StreamService<LiveThreadSubagents>()(
  "thread/LiveThreadSubagents",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.Array(OrchestrationV2Subagent),
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.threadSubagents(threadId))),
        );
    }),
  );
}

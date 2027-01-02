import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { SubagentsSummary } from "../domain/thread/subagentsOverview.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** Whether a thread has subagents, and what they ask for, from its projection and shells. */
export class LiveSubagentsSummary extends Query.StreamService<LiveSubagentsSummary>()(
  "thread/LiveSubagentsSummary",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: SubagentsSummary,
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.subagentsSummary(threadId))),
        );
    }),
  );
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { BackgroundWork } from "../domain/thread/backgroundWork.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** A thread's background commands and subagents, for the work line at the end of its timeline. */
export class LiveBackgroundWork extends Query.StreamService<LiveBackgroundWork>()(
  "thread/LiveBackgroundWork",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: BackgroundWork,
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.backgroundWork(threadId))),
        );
    }),
  );
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { RunStop } from "../domain/thread/threadNow.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** A Stop the thread's agent has not finished, for the run-stop line at the end of its timeline. */
export class LiveRunStop extends Query.StreamService<LiveRunStop>()("thread/LiveRunStop", {
  args: { environmentId: EnvironmentId, threadId: ThreadId },
  success: Schema.NullOr(RunStop),
  error: ClientError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.runStop(threadId))),
        );
    }),
  );
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A thread's title from its environment's shell, or looked up once when the shell omits it, as
 * apps/web useThreadReadTarget reads it. Empty while unknown or when the read fails.
 */
export class LiveThreadTitle extends Query.StreamService<LiveThreadTitle>()(
  "thread/LiveThreadTitle",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.String,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route
          .stream(
            environmentId,
            Stream.unwrap(Effect.map(ThreadApi, (api) => api.threadTitle(threadId))),
          )
          .pipe(Stream.catch(() => Stream.make("")));
    }),
  );
}

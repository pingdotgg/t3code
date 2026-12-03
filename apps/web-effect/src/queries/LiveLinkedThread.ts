import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { ThreadDetail } from "../model.ts";
import { LinkedThreadsApi, type LinkedThreadState } from "../services/LinkedThreadsApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A linked environment's thread, read through the environment that links it. A stopped read
 * keeps the last detail it showed; `error` says why it stopped, for `linkedThreadFailure`.
 */
export class LiveLinkedThread extends Query.StreamService<LiveLinkedThread>()(
  "thread/LiveLinkedThread",
  {
    args: { environmentId: EnvironmentId, linkedEnvironmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.Struct({
      detail: Schema.NullOr(ThreadDetail),
      working: Schema.Boolean,
      error: Schema.Unknown,
    }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<LinkedThreadsApi>();
      return ({ environmentId, linkedEnvironmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(LinkedThreadsApi, (api) => api.follow({ linkedEnvironmentId, threadId })),
          ).pipe(
            Stream.mapAccum(
              (): ThreadDetail | null => null,
              (last, state: LinkedThreadState) => {
                const detail = state.detail ?? last;
                return [detail, [{ ...state, detail }]] as const;
              },
            ),
          ),
        );
    }),
  );
}

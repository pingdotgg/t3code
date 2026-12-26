import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A short-lived URL for an image a tool call opened in the thread's workspace, as apps/web's
 * viewed-images strip mints it. `null` when the host cannot serve it.
 */
export class GetViewedImageUrl extends Query.Service<GetViewedImageUrl>()(
  "thread/GetViewedImageUrl",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      path: Schema.String,
      hostOnly: Schema.Boolean,
    },
    success: Schema.NullOr(Schema.String),
    // Minted URLs are short-lived; a row scrolled back into view mints again after this.
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId, path, hostOnly }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(ThreadApi, (api) =>
              api.assetUrl({
                _tag: "media-file",
                threadId,
                path,
                ...(hostOnly ? { hostOnly: true } : {}),
              }),
            ),
          )
          .pipe(
            Effect.map((url): string | null => url),
            Effect.orElseSucceed(() => null),
          );
    }),
  );
}

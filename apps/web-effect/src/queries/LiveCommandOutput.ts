import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { CommandOutput } from "../domain/thread/threadNow.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi, ThreadApiRequestError } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * apps/web's commandOutput subscription: one command's output, streamed while it runs. Read only
 * while its panel shows, so a closed panel or another thread receives nothing.
 */
export class LiveCommandOutput extends Query.StreamService<LiveCommandOutput>()(
  "thread/LiveCommandOutput",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId, itemId: TurnItemId },
    success: CommandOutput,
    error: Schema.Union([ClientError, ThreadApiRequestError]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId, itemId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.commandOutput({ threadId, itemId }))),
        );
    }),
  );
}

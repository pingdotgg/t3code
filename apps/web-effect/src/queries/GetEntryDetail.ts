import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ClientError } from "../services/Environments.ts";
import { ThreadApi, ThreadApiRequestError } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A timeline entry's full turn item, read when its row is expanded. A revision never changes, so
 * each entry is read once. `null` means the server no longer has the item.
 */
export class GetEntryDetail extends Query.Service<GetEntryDetail>()("thread/GetEntryDetail", {
  args: {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    itemId: TurnItemId,
    revision: Schema.String,
  },
  success: Schema.NullOr(OrchestrationV2TurnItem),
  error: Schema.Union([ThreadApiRequestError, ClientError]),
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId, itemId, revision }) =>
        route.effect(
          environmentId,
          Effect.flatMap(ThreadApi, (api) => api.turnItem({ threadId, itemId, revision })),
        );
    }),
  );
}

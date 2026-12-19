import { EnvironmentId, ThreadHandoffOption, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { ClientError } from "../services/Environments.ts";
import { ThreadApi, ThreadApiRequestError } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** apps/web threadHandoffEnvironment.options: the linked machines a thread could move to. */
export class GetThreadHandoffOptions extends Query.Service<GetThreadHandoffOptions>()(
  "thread/GetThreadHandoffOptions",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.Array(ThreadHandoffOption),
    error: Schema.Union([ThreadApiRequestError, ClientError]),
    // Each read asks every linked environment for a matching project.
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(ThreadApi, (api) => api.threadHandoffOptions(threadId)),
        );
    }),
  );
}

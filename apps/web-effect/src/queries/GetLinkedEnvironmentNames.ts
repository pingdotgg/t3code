import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ClientError } from "../services/Environments.ts";
import { LinkedEnvironmentNamesError, LinkedThreadsApi } from "../services/LinkedThreadsApi.ts";
import { environmentRouter } from "./environment.ts";

/** The labels an environment knows its linked environments by. */
export class GetLinkedEnvironmentNames extends Query.Service<GetLinkedEnvironmentNames>()(
  "thread/GetLinkedEnvironmentNames",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.ReadonlyMap(EnvironmentId, Schema.String),
    error: Schema.Union([LinkedEnvironmentNamesError, ClientError]),
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<LinkedThreadsApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(LinkedThreadsApi, (api) => api.names),
        );
    }),
  );
}

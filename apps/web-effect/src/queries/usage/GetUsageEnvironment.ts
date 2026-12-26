import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { UsageEnvironment } from "../../domain/usage/usageModel.ts";
import { UsageError } from "../../services/UsageApi.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

/** An environment's name, keybindings and saved model prices, as the Usage page shows them. */
export class GetUsageEnvironment extends Query.Service<GetUsageEnvironment>()(
  "usage/GetUsageEnvironment",
  {
    args: { environmentId: EnvironmentId },
    success: UsageEnvironment,
    error: UsageError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(WorkflowsApi, (api) => api.usage.environment),
        );
    }),
  );
}

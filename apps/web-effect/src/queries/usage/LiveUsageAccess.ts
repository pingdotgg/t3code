import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { UsageAccessContext } from "../../domain/usage/usageModel.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

/** Whether this session may answer an environment's usage access question, and who is answered. */
export class LiveUsageAccess extends Query.StreamService<LiveUsageAccess>()(
  "usage/LiveUsageAccess",
  { args: { environmentId: EnvironmentId }, success: UsageAccessContext },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(WorkflowsApi, (api) => api.usage.accessContext)),
        );
    }),
  );
}

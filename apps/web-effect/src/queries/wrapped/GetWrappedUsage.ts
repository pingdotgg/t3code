import { wrappedUsageInput } from "@t3tools/client-runtime/state/wrapped";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageSummary } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { UsageError } from "../../services/UsageApi.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * What every tool on one machine spent since `since`, as apps/web's Wrapped reads
 * `serverEnvironment.usageSummary`: each scan as it arrives, the last one whole. `answered` counts
 * the machine's usage access answers, so an answer reads again, as apps/web's scan settings do.
 */
export class GetWrappedUsage extends Query.StreamService<GetWrappedUsage>()(
  "wrapped/GetWrappedUsage",
  {
    args: { environmentId: EnvironmentId, since: Schema.Number, answered: Schema.Number },
    success: UsageSummary,
    error: UsageError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId, since }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(WorkflowsApi, (api) => api.usage.summary(wrappedUsageInput(since), false)),
          ),
        );
    }),
  );
}

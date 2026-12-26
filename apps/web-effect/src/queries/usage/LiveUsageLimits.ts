import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { LimitSource } from "../../domain/usage/usageModel.ts";
import { UsageRequestError } from "../../services/UsageApi.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

export const UsageLimitsAnswer = Schema.Struct({
  source: LimitSource,
  /** When the first answer arrived; later ones keep it, so limits don't repaint as time ticks. */
  now: Schema.Number,
});
export type UsageLimitsAnswer = typeof UsageLimitsAnswer.Type;

/**
 * One environment's providers for the Limits tab, live. `refresh` asks each provider to read its
 * limits again first.
 */
export class LiveUsageLimits extends Query.StreamService<LiveUsageLimits>()(
  "usage/LiveUsageLimits",
  {
    args: { environmentId: EnvironmentId, refresh: Schema.Boolean },
    success: UsageLimitsAnswer,
    error: UsageRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId, refresh }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(WorkflowsApi, (api) =>
              api.usage.limitSource(refresh).pipe(
                Stream.mapEffect((source) =>
                  Effect.map(Clock.currentTimeMillis, (now) => ({ source, now })),
                ),
                Stream.mapAccum(
                  (): number | null => null,
                  (first, { source, now }) => {
                    const answeredAt = first ?? now;
                    return [answeredAt, [{ source, now: answeredAt }]] as const;
                  },
                ),
              ),
            ),
          ),
        );
    }),
  );
}

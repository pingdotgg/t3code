import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageSummary, UsageSummaryInput } from "@t3tools/contracts/usage";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { UsageWindowDays } from "../../domain/usage/usageModel.ts";
import { UsageError } from "../../services/UsageApi.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

export const UsageSummaryAnswer = Schema.Struct({
  summary: UsageSummary,
  /** The window the summary covers, made when the read started. */
  window: UsageSummaryInput,
  days: UsageWindowDays,
  /** The read is over: apps/web stops waiting even when a slow source still reports refreshing. */
  settled: Schema.Boolean,
});
export type UsageSummaryAnswer = typeof UsageSummaryAnswer.Type;

/**
 * One environment's usage over the last `days`: a kept or saved answer first, then fresher ones
 * as they arrive, and the last one again once the read is over. `fresh` skips the kept answer.
 */
export class LiveUsageSummary extends Query.StreamService<LiveUsageSummary>()(
  "usage/LiveUsageSummary",
  {
    args: { environmentId: EnvironmentId, days: UsageWindowDays, fresh: Schema.Boolean },
    success: UsageSummaryAnswer,
    error: UsageError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      return ({ environmentId, days, fresh }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const api = yield* WorkflowsApi;
              const now = yield* DateTime.now;
              const window = makeWindow(days, DateTime.toDate(now), days === 1 ? "hour" : "day");
              return api.usage.summary(window, fresh).pipe(
                Stream.map((summary): UsageSummaryAnswer => ({
                  summary,
                  window,
                  days,
                  settled: false,
                })),
                Stream.mapAccum(
                  (): UsageSummaryAnswer | null => null,
                  (_, answer) => [answer, [answer]] as const,
                  {
                    onHalt: (last) => (last === null ? [] : [{ ...last, settled: true }]),
                  },
                ),
              );
            }),
          ),
        );
    }),
  );
}

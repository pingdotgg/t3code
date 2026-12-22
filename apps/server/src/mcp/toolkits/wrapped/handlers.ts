import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as WrappedService from "../../../wrapped/WrappedService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { WrappedToolkit } from "./tools.ts";

const MAX_MODELS = 10;

export const layer = McpToolAccess.toLayer(WrappedToolkit, {
  t3_wrapped_read: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const wrapped = yield* WrappedService.WrappedService;
      const timeZone = input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const now = yield* DateTime.now;
      const summary = yield* wrapped
        .readSummary({ year: input.year ?? DateTime.getPartUtc(now, "year"), timeZone })
        .pipe(
          Effect.mapError((error) =>
            error.stage === "validation"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "`timeZone` must be an IANA zone, such as Europe/Berlin.",
                })
              : unavailable(),
          ),
        );
      const { dailyActivity, ...activity } = summary.orchestration;
      const { status, totals, costUsd, cacheSavingsUsd, providers, models } = summary.usage;
      return {
        year: summary.year,
        timeZone: summary.timeZone,
        generatedAt: summary.generatedAt,
        activeDays: dailyActivity.filter((day) => day.runs > 0).length,
        activity,
        usage: {
          status,
          totals,
          costUsd,
          cacheSavingsUsd,
          providers,
          models: models.slice(0, MAX_MODELS),
        },
      };
    }),
  ),
});

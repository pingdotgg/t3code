import { extractAppStackFrames } from "@t3tools/shared/telemetryScrub";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import * as AnalyticsService from "../telemetry/AnalyticsService.ts";

/** At Full, a defect is reported as its class and app frames. Its message and stack stay local. */
const reportDefect = (defect: unknown) =>
  Effect.serviceOption(AnalyticsService.AnalyticsService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (analytics) =>
          analytics.recordError({
            runtime: "server",
            source: "defect",
            errorTag:
              Predicate.hasProperty(defect, "_tag") && typeof defect._tag === "string"
                ? defect._tag
                : defect instanceof Error
                  ? defect.name
                  : typeof defect,
            appFrames: extractAppStackFrames(defect),
          }),
      }),
    ),
  );

// RpcServer reports typed failures too; log only defects.
const reporter: ErrorReporter.ErrorReporter = {
  [ErrorReporter.TypeId]: ErrorReporter.TypeId,
  report: ({ cause, fiber }) => {
    for (const reason of cause.reasons) {
      if (reason._tag !== "Die" || ErrorReporter.isIgnored(reason.defect)) continue;
      Effect.runForkWith(fiber.context)(
        Effect.logError("Unhandled defect", Cause.fromReasons([reason])).pipe(
          Effect.andThen(reportDefect(reason.defect)),
        ),
      );
    }
  },
};

export const layer = ErrorReporter.layer([reporter]);

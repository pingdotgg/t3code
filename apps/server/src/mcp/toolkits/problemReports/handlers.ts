import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { reportIdOf } from "../../../problemReports/problemReportLogs.ts";
import * as ProblemReportService from "../../../problemReports/ProblemReportService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ProblemReportToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ProblemReportToolkit, {
  t3_report_problem: McpToolAccess.actsAsOwner(
    "report problems in the name of this environment's owner",
    (input, activeRunId) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        const reports = yield* ProblemReportService.ProblemReportService;
        return yield* reports
          .submit({
            // The run keeps the same words said again later a report of their own.
            reportId: reportIdOf([
              thread?.threadId ?? "",
              activeRunId ?? "",
              input.about,
              input.note,
            ]),
            note: input.note,
            detected: null,
            ...(input.about === "tandem" ? { area: "tandem" as const } : {}),
          })
          .pipe(
            Effect.mapError((error) =>
              error.reason === "unreachable"
                ? new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    // The dialog keeps its report; nothing keeps this one.
                    message:
                      "TruSphere could not be reached, so the report may not have been filed, and it is not kept. To retry now, send exactly the same words.",
                  })
                : new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
      }),
  ),
});

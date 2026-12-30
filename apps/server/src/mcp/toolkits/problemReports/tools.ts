import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ProblemReportSubmitResult,
  ProblemReportToolInput,
} from "@t3tools/contracts/problemReports";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProblemReportService from "../../../problemReports/ProblemReportService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ReportProblemTool = Tool.make("t3_report_problem", {
  description:
    "Send the user's own report of a problem with The Hub or Tandem, such as 'report a problem: Tandem keeps missing my first word', to the team that fixes them. Only when the user asks to report something; their asking is the approval, so send it at once and don't ask them to confirm or for more detail. Not for a bug in the user's own project, a problem you noticed yourself, or feedback for the T3 team (t3_feedback). Recent logs without any conversation are added for you, and for 'tandem' what Tandem did in the last 15 minutes, without words. Returns the key and link of the item that was filed; tell the user the key.",
  parameters: ProblemReportToolInput,
  success: ProblemReportSubmitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProblemReportService.ProblemReportService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Report a problem with The Hub")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileProblemReportsOn);

export const ProblemReportToolkit = Toolkit.make(ReportProblemTool);

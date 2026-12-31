import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { clampedPositiveInt, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewListResult, PreviewTabId } from "@t3tools/contracts/preview";
import { PreviewAutomationError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PreviewManager.PreviewManager,
    PreviewAutomationBroker.PreviewAutomationBroker,
    ServerSettings.ServerSettingsService,
  ],
};
const PreviewListTool = Tool.make("t3_preview_list", {
  ...shared,
  description:
    "List thread tabs. Use preview_* only on runtime:'server'. Tell the user other tabs are local to their desktop and unreachable here.",
  parameters: Schema.Struct({
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(50)),
  }),
  success: Schema.Struct({
    ...PreviewListResult.fields,
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const PreviewCloseTool = Tool.make("t3_preview_close", {
  ...shared,
  description: "Close a tab this thread owns when done.",
  parameters: Schema.Struct({ tabId: PreviewTabId }),
  success: Schema.Struct({}),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const PreviewControlsToolkit = Toolkit.make(PreviewListTool, PreviewCloseTool);

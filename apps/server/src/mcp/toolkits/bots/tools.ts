import {
  BotNotImplementedError,
  OrchestratorMcpFailure,
  REFRESH_BOTS_MCP_TOOL,
  RefreshBotsRequest,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const RefreshBotsTool = Tool.make(REFRESH_BOTS_MCP_TOOL, {
  description:
    "Operate Refresh Bots. List Bots and Schedule IDs, enable or disable a Schedule, trigger Runs, or emit JSON topic messages.",
  parameters: RefreshBotsRequest,
  success: Schema.Struct({ result: Schema.Json }),
  failure: Schema.Union([BotNotImplementedError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
});

export const BotsToolkit = Toolkit.make(RefreshBotsTool);

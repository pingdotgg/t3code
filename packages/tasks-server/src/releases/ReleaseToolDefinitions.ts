import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import {
  McpInvocationContext,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";

export const ReleaseToolkit = Toolkit.make(
  Tool.make("thread_deploy", {
    description:
      "Deploy this thread's work, exactly like the Deploy button: merges the thread's latest commit to the project's main branch, then runs the project's deploy command in a temporary copy. Call it only when the user asks you to deploy in this turn. Commit your work first. It runs in the background; the result is posted to this thread when it finishes.",
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService),
);

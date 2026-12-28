import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ExtensionTool } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";

/**
 * The build extension's agent tools, made from the definitions it added at startup. They act as
 * this environment's person, so only the owner's own threads see them.
 */
export const extensionToolkit = (tools: ReadonlyArray<ExtensionTool>) =>
  Toolkit.make(
    ...tools.map((tool) =>
      Tool.make(tool.name, {
        description: tool.description,
        parameters: tool.parameters,
        success: tool.success,
        failure: OrchestratorMcpFailure,
        failureMode: "return" as const,
        dependencies: [McpInvocationContext.McpInvocationContext],
      })
        .annotate(Tool.Readonly, tool.access === "read")
        .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly),
    ),
  );

const asFailure = (tool: ExtensionTool) => (params: unknown) =>
  tool.handle(params).pipe(
    Effect.mapError(
      (failure) =>
        new OrchestratorMcpFailure({
          code: failure.code === "failed" ? "orchestration_error" : failure.code,
          message: failure.message,
        }),
    ),
  );

/** `read` tools need a calling thread; `write` tools also need the caller's write access. */
export const extensionHandlers = (
  toolkit: ReturnType<typeof extensionToolkit>,
  tools: ReadonlyArray<ExtensionTool>,
) =>
  McpToolAccess.toLayer(
    toolkit,
    Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        tool.access === "read"
          ? McpToolAccess.readsAsCaller(asFailure(tool))
          : McpToolAccess.actsAsCaller(asFailure(tool)),
      ]),
    ) as never,
  );

import type { McpAppToolInfo, McpAppToolInfoInput } from "@t3tools/contracts/mcpApps";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { mcpAppFileName, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

/** Pick the document before minting its first URL. Loading the saved HTML even briefly can run stale scripts. */
export function mcpAppDocument(
  app: McpAppReference,
  documentId: string,
  result: AsyncResult.AsyncResult<McpAppToolInfo, unknown>,
) {
  const info = AsyncResult.isSuccess(result) ? result.value : undefined;
  return {
    pending: AsyncResult.isInitial(result),
    toolDefinition: info?.tool,
    resource: {
      _tag: "attachment" as const,
      attachmentId: info?.refreshedAttachmentId ?? app.attachmentId,
      fileName: mcpAppFileName(app),
      mimeType: "text/html",
      disposition: "inline" as const,
      renderIntent: "mcp-app" as const,
      mcpAppDocumentId: documentId,
    },
  };
}

export function createMcpAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    callTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:call-tool",
      tag: WS_METHODS.mcpAppsCallTool,
    }),
    toolInfo: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:tool-info",
      tag: WS_METHODS.mcpAppsToolInfo,
    }),
    /** Only the initial host lookup resolves a document. Tool approval checks stay independent. */
    toolInfoQuery: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:tool-info",
      // A reopened frame gets a new document ID. Never reuse a prior frame's choice.
      idleTtlMs: 0,
      execute: ({
        threadId,
        itemId,
        name,
      }: McpAppToolInfoInput & { readonly documentId: string }) =>
        request(WS_METHODS.mcpAppsToolInfo, { threadId, itemId, name, resolveDocument: true }).pipe(
          Effect.timeoutOrElse({
            duration: "2 seconds",
            orElse: () => Effect.succeed({ callable: false, readOnly: false }),
          }),
        ),
    }),
    readResource: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:read-resource",
      tag: WS_METHODS.mcpAppsReadResource,
    }),
    updateModelContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mcp-apps:update-model-context",
      tag: WS_METHODS.mcpAppsUpdateModelContext,
    }),
  };
}

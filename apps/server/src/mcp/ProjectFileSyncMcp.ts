import {
  ProjectFileSyncPeerInput,
  ProjectFileSyncPeerResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import { Tool, Toolkit } from "effect/ai";
import * as ProjectFileSync from "../project/ProjectFileSync.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { toolkitRegistration } from "./McpHttpServer.ts";
export const assertFileSyncClient = Effect.fn("ProjectFileSyncMcp.assertClient")(function* (
  scope: Pick<McpInvocationContext.McpInvocationScope, "client" | "linkedEnvironments">,
) {
  const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
  if (
    scope.client?.linked !== true ||
    scope.linkedEnvironments === false ||
    ceiling.runtimeMode !== "full-access" ||
    ceiling.interactionMode !== "default"
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "File sync requires a full-access machine link.",
    });
  }
});

const FileSyncTool = Tool.make("t3_project_file_sync", {
  description: "Exchange project files over a full-access machine link.",
  // MCP parameters need an object root, so the request union rides in one field.
  parameters: Schema.Struct({ request: ProjectFileSyncPeerInput }),
  success: ProjectFileSyncPeerResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, ProjectFileSync.ProjectFileSync],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyLinkedClients);

export const toolkit = Toolkit.make(FileSyncTool);
export const layer = toolkitRegistration(
  toolkit,
  McpToolAccess.toLayer(toolkit, {
    t3_project_file_sync: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        yield* assertFileSyncClient(scope);
        const sync = yield* ProjectFileSync.ProjectFileSync;
        return yield* sync
          .peer(input.request)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
      }),
    ),
  }),
);

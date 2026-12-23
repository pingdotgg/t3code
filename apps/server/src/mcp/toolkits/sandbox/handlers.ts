import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as BrokerSandboxes from "../../../workspace/BrokerSandboxes.ts";
import * as SandboxService from "../../../workspace/SandboxService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, readCaller } from "../../threadAccess.ts";
import { SandboxToolkit } from "./tools.ts";

const handlers = {
  sandbox_service_status: McpToolAccess.readsAsCaller(() =>
    SandboxService.SandboxService.pipe(Effect.flatMap((service) => service.status)),
  ),
  sandbox_exec: McpToolAccess.actsAsCaller(
    Effect.fn("SandboxToolkit.exec")(function* (input) {
      const caller = yield* readCaller();
      yield* assertFullAccess(
        caller,
        "Sandbox commands require a full-access conversation in default interaction mode.",
      );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access")
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The environment policy does not permit full-access sandbox commands.",
        });
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "Sandbox commands");
      const sandboxes = yield* BrokerSandboxes.BrokerSandboxes;
      return yield* sandboxes
        .execForThread({
          threadId: thread.thread.threadId,
          providerInstanceId: thread.thread.providerInstanceId,
          command: input.command,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof SandboxToolkit.tools>;

export const layer = McpToolAccess.toLayer(SandboxToolkit, handlers);

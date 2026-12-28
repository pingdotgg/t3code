import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as MemoryMonitor from "../../../resourceTelemetry/memoryMonitor/MemoryMonitor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MemoryToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  memory_inspect_host: McpToolAccess.audited(
    McpToolAccess.reads((input) =>
      Effect.flatMap(MemoryMonitor.MemoryMonitor, (monitor) =>
        monitor.inspect({
          threadId: input.threadId,
          detail: input.detail,
          limit: input.limit,
        }),
      ),
    ),
  ),
  memory_stop_run: McpToolAccess.audited(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const targetThreadId = input.threadId ?? scope.thread?.threadId;
          if (targetThreadId === undefined) {
            return yield* Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_input",
                message:
                  "Pass threadId when calling memory_stop_run outside a thread. Call memory_inspect_host to see threadId and runId pairs.",
              }),
            );
          }
          if (scope.thread?.subagent === true && targetThreadId !== scope.thread.threadId) {
            return yield* Effect.fail(
              new OrchestratorMcpFailure({
                code: "capability_denied",
                message: `Delegated subagents may only stop runs on their own thread (${scope.thread.threadId}).`,
              }),
            );
          }
          const monitor = yield* MemoryMonitor.MemoryMonitor;
          return yield* monitor.stopRun({
            threadId: targetThreadId,
            runId: input.runId,
            reason: input.reason,
            idempotencyKey: input.idempotencyKey,
            notifyThread: true,
          });
        }),
    ),
  ),
});

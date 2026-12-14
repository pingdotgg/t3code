import {
  type OrchestrationExecutionNode,
  type OrchestrationProviderThread,
  type OrchestrationRun,
  type OrchestrationTurnItem,
  RUN_STOPPED_BY_PROVIDER_REASON,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

export function makeInterruptResultTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocator["Service"];
  readonly run: OrchestrationRun;
  readonly rootNode: OrchestrationExecutionNode;
  readonly providerThread: OrchestrationProviderThread;
  readonly reason: string | undefined;
  readonly completedAt: DateTime.Utc;
}): OrchestrationTurnItem {
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-result",
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    providerThreadId: input.providerThread.id,
    providerTurnId: input.rootNode.providerTurnId,
    nativeItemRef: null,
    parentItemId: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-request",
    }),
    ordinal: input.run.ordinal * 100 + 98,
    status: "interrupted",
    title: "Interrupted",
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "run_interrupt_result",
    message: input.reason ?? RUN_STOPPED_BY_PROVIDER_REASON,
  };
}

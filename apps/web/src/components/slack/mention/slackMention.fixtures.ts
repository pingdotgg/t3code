import { NodeId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts";

import { makeThreadProjectionFixture } from "~/test-fixtures";

export function projectionWithRequest(
  kind: "user_input" | "command",
  status: "pending" | "resolved",
) {
  const projection = makeThreadProjectionFixture();
  const id = RuntimeRequestId.make("request");
  return {
    ...projection,
    runtimeRequests: [
      {
        id,
        nodeId: NodeId.make("node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status,
        responseCapability: { type: "message" as const },
        createdAt: projection.updatedAt,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item"),
        threadId: projection.thread.id,
        runId: null,
        nodeId: NodeId.make("node"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: projection.updatedAt,
        completedAt: projection.updatedAt,
        updatedAt: projection.updatedAt,
        type: "user_input_request" as const,
        requestId: id,
        questions: [
          {
            id: "q",
            header: "Q",
            question: "Which?",
            options: [{ label: "A", description: "a" }],
            multiSelect: false,
          },
        ],
      },
    ],
  };
}

import type {
  EnvironmentId,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
  Project,
} from "@t3tools/contracts";
import {
  type AgentAwarenessState,
  type SubagentRequestAwareness,
  projectThreadAwarenessV2,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";

// Where the server decides an agent needs the user's attention. It used to feed the T3 Connect
// relay. A device notifier subscribes to `ThreadManagementService.streamDomainEvents`, keeps
// events `affectsAgentAttention` accepts, and pushes `resolveAgentAttention` when its
// `agentAttentionIdentity` changes. Start it beside the effect worker in serverRuntimeStartup.

const DETAIL_MAX_LENGTH = 160;
// A failure's detail can quote the agent's output, which must not reach a lock screen.
const REDACTED_FAILURE_DETAIL = "The agent run failed.";

function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

/** Whether an event can change what a thread asks of the user. @public */
export function affectsAgentAttention(
  event: Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
): boolean {
  if (
    event.type === "thread.created" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "historyOrigin" in event.payload &&
    event.payload.historyOrigin === "v1_import"
  ) {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    case "turn-item.updated":
      return (
        isTurnItemPayload(event.payload) &&
        (turnItemUpdateCanEndBackgroundWork(event.payload) ||
          turnItemCanChangeUserWait(event.payload))
      );
    // Unsettling must not re-alert a dismissed result.
    default:
      return false;
  }
}

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(thread: AgentAwarenessThread, state: AgentAwarenessState | null) {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

/** What a thread asks of the user, or null when nothing should reach a device. @public */
export function resolveAgentAttention(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: AgentAwarenessThread;
  readonly project: Pick<Project, "title">;
  readonly pendingSubagentRequest: SubagentRequestAwareness | null;
}): AgentAwarenessState | null {
  const state = projectThreadAwarenessV2(input);
  if (state === null || snoozedCompletion(input.thread, state)) return null;
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, DETAIL_MAX_LENGTH)
    .trim();
  return detail ? { ...rest, detail } : rest;
}

/** Equal identities need no new push. @public */
export function agentAttentionIdentity(
  state: AgentAwarenessState | null,
  subagentRequest: SubagentRequestAwareness | null = null,
): string {
  if (state === null) return "null";
  const { updatedAt: _updatedAt, ...meaningful } = state;
  // A child's next request reads the same as its last one, but it is a new wait.
  return JSON.stringify(
    subagentRequest === null ? meaningful : [meaningful, subagentRequest.requestId],
  );
}

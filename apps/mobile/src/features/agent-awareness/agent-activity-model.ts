import { isListedThreadLineage } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { compareTimestamps } from "../../lib/time";

type ThreadActivityInput = Pick<
  EnvironmentThreadShell,
  "latestRun" | "runtime" | "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
>;

export type AgentActivityStatus =
  | "approval"
  | "input"
  | "starting"
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted"
  | "disconnected";

export function agentActivityStatus(
  thread: ThreadActivityInput,
  connected: boolean,
): AgentActivityStatus | null {
  const status =
    thread.runtime && thread.runtime.status !== "idle"
      ? thread.runtime.status
      : thread.latestRun?.status;
  const active =
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting";
  const needsApproval = thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval";
  const needsInput = thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input";
  if (!connected && (active || needsApproval || needsInput)) return "disconnected";
  if (needsApproval) return "approval";
  if (needsInput) return "input";
  switch (status) {
    case "preparing":
    case "starting":
      return "starting";
    case "queued":
    case "running":
    case "waiting":
    case "completed":
    case "failed":
      return status;
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "interrupted";
    default:
      return null;
  }
}

export type AgentActivityGroup = "attention" | "inProgress" | "disconnected" | "recent";

export function agentActivityGroup(status: AgentActivityStatus): AgentActivityGroup {
  switch (status) {
    case "approval":
    case "input":
      return "attention";
    case "starting":
    case "queued":
    case "running":
    case "waiting":
      return "inProgress";
    case "disconnected":
      return status;
    default:
      return "recent";
  }
}

export function listAgentActivity(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  connectedIds: ReadonlySet<string>,
) {
  return threads
    .flatMap((thread) => {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        !isListedThreadLineage(thread.lineage)
      ) {
        return [];
      }
      const status = agentActivityStatus(thread, connectedIds.has(thread.environmentId));
      return status === null ? [] : [{ thread, status, group: agentActivityGroup(status) }];
    })
    .sort((left, right) =>
      compareTimestamps(
        right.thread.latestRun?.completedAt ?? right.thread.updatedAt,
        left.thread.latestRun?.completedAt ?? left.thread.updatedAt,
      ),
    );
}

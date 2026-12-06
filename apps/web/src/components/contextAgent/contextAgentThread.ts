import { boardWaitingCount } from "@t3tools/client-runtime/context-agent-board-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";

import { useRightPanelStore } from "../../rightPanelStore";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";

/** Whether a thread runs on context-agent, by the driver of its provider instance. */
export function useIsContextAgentThread(
  environmentId: EnvironmentId,
  providerInstanceId: EnvironmentThreadShell["providerInstanceId"] | undefined,
): boolean {
  const providers = useEnvironmentProviders().get(environmentId);
  return (
    providers?.find((provider) => provider.instanceId === providerInstanceId)?.driver ===
    "contextAgent"
  );
}

/**
 * Opens the thread's Goal board as a tab of its right panel; undefined unless the thread runs on
 * context-agent, the only provider whose Goal has a board.
 */
export function useGoalBoardOpener(
  environmentId: EnvironmentId,
  thread: Pick<EnvironmentThreadShell, "id" | "providerInstanceId"> | null | undefined,
): (() => void) | undefined {
  const isContextAgent = useIsContextAgentThread(environmentId, thread?.providerInstanceId);
  if (!isContextAgent || thread == null) return undefined;
  return () =>
    useRightPanelStore.getState().openContextAgentBoard(scopeThreadRef(environmentId, thread.id));
}

/**
 * How many things the thread's Goal waits for a person on: open decisions, cards waiting for
 * approval and its agents' tool calls. Zero unless the thread runs on context-agent.
 */
export function useGoalBoardWaiting(
  environmentId: EnvironmentId,
  thread: Pick<EnvironmentThreadShell, "id" | "providerInstanceId"> | null | undefined,
): number {
  const isContextAgent = useIsContextAgentThread(environmentId, thread?.providerInstanceId);
  const { data } = useEnvironmentQuery(
    isContextAgent && thread != null
      ? contextAgentBoardEnvironment.board({ environmentId, input: { threadId: thread.id } })
      : null,
  );
  return isContextAgent ? boardWaitingCount(data) : 0;
}

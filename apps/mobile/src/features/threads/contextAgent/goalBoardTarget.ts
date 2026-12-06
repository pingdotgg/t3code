import type { ContextAgentBoardAgentStatus, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { contextAgentBoardEnvironment } from "../../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../../state/query";
import type { SubagentRowTone } from "../threadAgentsPresentation";

/** The thread whose Goal board a sheet shows; a route's params, so a type and not an interface. */
export type GoalBoardTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

/** One of the board's agents, opened from the board sheet. */
export type CardAgentTarget = GoalBoardTarget & {
  /** The engine's subagent id, as the board's agents carry it. */
  readonly subagentId: string;
  /** What the board called the agent when it was opened. */
  readonly title: string;
};

/**
 * The thread's board while a view of it is mounted; nothing is read for a null target, such as a
 * thread that does not run on context-agent.
 */
export function useGoalBoard(target: GoalBoardTarget | null) {
  return useEnvironmentQuery(
    target === null
      ? null
      : contextAgentBoardEnvironment.board({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        }),
  );
}

/** A board agent's status in the words and colors of the thread's own agents. */
export const BOARD_AGENT_STATUS = {
  running: { tone: "working", label: msg("Working", { $context: "agent status" }) },
  completed: { tone: "completed", label: msg("Completed", { $context: "agent status" }) },
  failed: { tone: "failed", label: msg("Failed", { $context: "agent status" }) },
  cancelled: { tone: "stopped", label: msg("Cancelled", { $context: "agent status" }) },
} satisfies Record<
  ContextAgentBoardAgentStatus,
  { readonly tone: SubagentRowTone; readonly label: string }
>;

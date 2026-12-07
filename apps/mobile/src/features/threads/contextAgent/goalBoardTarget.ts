import type { ContextAgentBoardAgentStatus, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react-native";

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
  running: { tone: "working", label: msg({ context: "agent status" })`Working` },
  completed: { tone: "completed", label: msg({ context: "agent status" })`Completed` },
  failed: { tone: "failed", label: msg({ context: "agent status" })`Failed` },
  cancelled: { tone: "stopped", label: msg({ context: "agent status" })`Cancelled` },
} satisfies Record<
  ContextAgentBoardAgentStatus,
  { readonly tone: SubagentRowTone; readonly label: string | Msg }
>;

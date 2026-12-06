/**
 * The context-agent board as a thread sees it: the agents its Goal's kanban board runs. The engine
 * owns the board; the server follows it per engine conversation and streams one snapshot per
 * change. Later parts of the board (cards, decisions, approvals) join the snapshot as optional
 * keys, so an older client keeps decoding a newer server's snapshots.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";

export const CONTEXT_AGENT_WS_METHODS = {
  subscribeBoard: "contextAgent.subscribeBoard",
} as const;

export const ContextAgentSubscribeBoardInput = Schema.Struct({ threadId: ThreadId });
export type ContextAgentSubscribeBoardInput = typeof ContextAgentSubscribeBoardInput.Type;

/**
 * What a board agent does for the Goal: work on a card, check a card, check the Goal branch, check
 * one Goal outcome, or resolve the Goal branch's conflicts with the user's branch.
 */
export const ContextAgentBoardAgentRole = Schema.Literals([
  "card",
  "card_verify",
  "goal_verify",
  "outcome_verify",
  "goal_merge",
]);
export type ContextAgentBoardAgentRole = typeof ContextAgentBoardAgentRole.Type;

/** In the words thread lineage uses, so its labels and status dots apply. */
export const ContextAgentBoardAgentStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type ContextAgentBoardAgentStatus = typeof ContextAgentBoardAgentStatus.Type;

export const ContextAgentBoardAgent = Schema.Struct({
  /** The engine's subagent id; later steps open the agent's conversation by it. */
  id: Schema.String,
  /** The engine's name for the agent, such as `card-s1-g2`. */
  name: Schema.String,
  role: ContextAgentBoardAgentRole,
  /** The card it works on or checks; null for the Goal's own agents. */
  cardId: Schema.NullOr(Schema.String),
  /** Null when the card is no longer on the Goal's Plan. */
  cardTitle: Schema.NullOr(Schema.String),
  status: ContextAgentBoardAgentStatus,
  startedAt: IsoDateTime,
  /** Null while it runs. */
  endedAt: Schema.NullOr(IsoDateTime),
});
export type ContextAgentBoardAgent = typeof ContextAgentBoardAgent.Type;

export const ContextAgentBoardSnapshot = Schema.Struct({
  /** The engine conversation the thread runs as. */
  sessionId: Schema.String,
  /**
   * The Goal the agents belong to: the one running as a board, or else the latest Goal that ran
   * agents. Null before any.
   */
  goalInstanceId: Schema.NullOr(Schema.String),
  /** The Goal's agents, oldest first. */
  agents: Schema.Array(ContextAgentBoardAgent),
});
export type ContextAgentBoardSnapshot = typeof ContextAgentBoardSnapshot.Type;

/** Null when the thread is not a context-agent thread, or its engine conversation is unknown. */
export const ContextAgentBoardUpdate = Schema.NullOr(ContextAgentBoardSnapshot);
export type ContextAgentBoardUpdate = typeof ContextAgentBoardUpdate.Type;

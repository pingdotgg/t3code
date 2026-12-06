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
  subscribeCardAgent: "contextAgent.subscribeCardAgent",
  command: "contextAgent.command",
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

/** The most messages one view of an agent's conversation asks for: the engine's page limit. */
const CONTEXT_AGENT_TRANSCRIPT_MAX_LIMIT = 500;

export const ContextAgentSubscribeCardAgentInput = Schema.Struct({
  threadId: ThreadId,
  /** The engine's subagent id, as the board's agents carry it. */
  subagentId: Schema.String,
  /** The newest this many messages; a client asks for more to read further back. */
  limit: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: CONTEXT_AGENT_TRANSCRIPT_MAX_LIMIT }),
  ),
});
export type ContextAgentSubscribeCardAgentInput = typeof ContextAgentSubscribeCardAgentInput.Type;

/** A tool the agent called in a message, without its arguments or result. */
export const ContextAgentTranscriptTool = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: Schema.Literals(["running", "done", "failed"]),
});
export type ContextAgentTranscriptTool = typeof ContextAgentTranscriptTool.Type;

/**
 * One message of a board agent's conversation. `user` messages are its task and what it was sent
 * since, from the board or a person; `assistant` messages are the agent's own.
 */
export const ContextAgentTranscriptMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  /** Markdown; a very long message is cut short. */
  text: Schema.String,
  tools: Schema.Array(ContextAgentTranscriptTool),
});
export type ContextAgentTranscriptMessage = typeof ContextAgentTranscriptMessage.Type;

export const ContextAgentCardAgentSnapshot = Schema.Struct({
  /** The engine conversation the thread runs as. */
  sessionId: Schema.String,
  agent: ContextAgentBoardAgent,
  /** The newest messages the view asked for, oldest first. */
  messages: Schema.Array(ContextAgentTranscriptMessage),
  /** Whether the conversation has messages before these. */
  hasOlder: Schema.Boolean,
});
export type ContextAgentCardAgentSnapshot = typeof ContextAgentCardAgentSnapshot.Type;

/** Null when the thread is not a context-agent thread, or the engine does not know the agent. */
export const ContextAgentCardAgentUpdate = Schema.NullOr(ContextAgentCardAgentSnapshot);
export type ContextAgentCardAgentUpdate = typeof ContextAgentCardAgentUpdate.Type;

/**
 * What a client asks of a thread's context-agent board. One RPC carries them all, so each later
 * one (answering a decision or an approval, approving or cancelling a card) is a new case, not a
 * new method to register and authorize.
 */
export const ContextAgentCommand = Schema.TaggedUnion({
  /**
   * A person's message to a board agent. A running agent reads it when one of its tool calls
   * returns; an ended card agent is woken in its conversation, or the message goes to the Goal's
   * planner when its card cannot reopen.
   */
  SendCardAgentMessage: { subagentId: Schema.String, text: Schema.String },
});
export type ContextAgentCommand = typeof ContextAgentCommand.Type;

export const ContextAgentCommandInput = Schema.Struct({
  threadId: ThreadId,
  command: ContextAgentCommand,
});
export type ContextAgentCommandInput = typeof ContextAgentCommandInput.Type;

/**
 * What became of a message to a board agent: queued for the running agent, its card reopened in
 * the ended agent's conversation, or handed to the Goal's planner.
 */
export const ContextAgentCardAgentMessageDelivery = Schema.Literals([
  "queued",
  "card_reopened",
  "sent_to_planner",
]);
export type ContextAgentCardAgentMessageDelivery = typeof ContextAgentCardAgentMessageDelivery.Type;

/** One case per command, so a client reads what its command did. */
export const ContextAgentCommandResult = Schema.TaggedUnion({
  CardAgentMessageSent: { delivery: ContextAgentCardAgentMessageDelivery },
});
export type ContextAgentCommandResult = typeof ContextAgentCommandResult.Type;

/**
 * Why a command did nothing. `unknown_thread`: the thread does not run on context-agent, or not
 * yet. `unreachable`: the app did not answer. `agent_not_found`, `agent_finished` (a check or merge
 * that ended, which a message does not wake) and `empty_message` are the app's refusals; `refused`
 * is any other.
 */
export class ContextAgentCommandError extends Schema.TaggedError<ContextAgentCommandError>()(
  "ContextAgentCommandError",
  {
    reason: Schema.Literals([
      "unknown_thread",
      "unreachable",
      "agent_not_found",
      "agent_finished",
      "empty_message",
      "refused",
    ]),
    message: Schema.String,
  },
) {}

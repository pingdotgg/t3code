/**
 * A thread's context-agent board: its Goal, the Plan's cards and the agents the board runs, one
 * snapshot per engine change. Later parts (decisions, approvals) join the snapshot as optional
 * keys, so an older client keeps decoding a newer server's snapshots.
 */
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
} from "./baseSchemas.ts";

export const CONTEXT_AGENT_WS_METHODS = {
  subscribeBoard: "contextAgent.subscribeBoard",
  subscribeCardAgent: "contextAgent.subscribeCardAgent",
  command: "contextAgent.command",
  readCard: "contextAgent.readCard",
  subscribeAttention: "contextAgent.subscribeAttention",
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

/** A card's column on the Goal's board, in the engine's words. */
export const ContextAgentCardStatus = Schema.Literals([
  "backlog",
  "ready",
  "in_progress",
  "verify",
  "human_decision",
  "done",
  "blocked",
]);
export type ContextAgentCardStatus = typeof ContextAgentCardStatus.Type;

/**
 * Why the board stopped or delayed a card: it waits to try again after a failure, the planner
 * replaces it, it failed too often, its work conflicts with the Goal branch, its queue item could
 * not be read, the Goal changed under it, or a later check found its finished work broken.
 */
export const ContextAgentCardStopReason = Schema.Literals([
  "retry_backoff",
  "replan_requested",
  "repeated_failure",
  "merge_conflict",
  "unreadable",
  "goal_changed",
  "upstream_regressed",
]);
export type ContextAgentCardStopReason = typeof ContextAgentCardStopReason.Type;

/**
 * How the card's last attempt failed: its agent's run, a cut from outside the run, its worktree,
 * its check, a Goal branch that kept moving, or a bug.
 */
export const ContextAgentCardFailure = Schema.Literals([
  "agent",
  "cut_off",
  "worktree",
  "verification",
  "goal_branch_kept_moving",
  "defect",
]);
export type ContextAgentCardFailure = typeof ContextAgentCardFailure.Type;

export const ContextAgentCardStop = Schema.Struct({
  reason: ContextAgentCardStopReason,
  failure: ForwardCompatibleNullable(ContextAgentCardFailure),
  /** Words to show with it: a checker's or the planner's note, or the conflicting files. */
  note: Schema.NullOr(Schema.String),
});
export type ContextAgentCardStop = typeof ContextAgentCardStop.Type;

/**
 * A card the planner added while the board runs, waiting for approval. `review` is the auto
 * permission mode's reviewer's answer when it would not approve the card itself: it asks the user,
 * or would block the card; null when no reviewer looked.
 */
export const ContextAgentCardApproval = Schema.Struct({
  review: Schema.NullOr(
    Schema.Struct({ decision: Schema.Literals(["ask", "block"]), reason: Schema.String }),
  ),
});
export type ContextAgentCardApproval = typeof ContextAgentCardApproval.Type;

export const ContextAgentBoardCard = Schema.Struct({
  id: Schema.String,
  /** Its place in the Plan from 1: the `#n` the engine's `/board` command names it by. */
  number: PositiveInt,
  title: Schema.String,
  status: ContextAgentCardStatus,
  /** Put on hold: nothing runs it until it is released. */
  held: Schema.Boolean,
  /** Null unless it waits for approval. */
  approval: Schema.NullOr(ContextAgentCardApproval),
  /** How many of its attempts failed. */
  failures: NonNegativeInt,
  /** Why the board stopped or delayed it; null while nothing does. */
  stop: ForwardCompatibleNullable(ContextAgentCardStop),
  /** The Goal outcomes it serves, by id. */
  outcomes: Schema.Array(Schema.String),
  /** The cards it waits for, by id. */
  dependsOn: Schema.Array(Schema.String),
});
export type ContextAgentBoardCard = typeof ContextAgentBoardCard.Type;

/**
 * Where a Goal outcome stands: no card serves it, its cards are not done, it waits for a check, or
 * the check judged it met or not.
 */
export const ContextAgentOutcomeState = Schema.Literals([
  "unplanned",
  "in_progress",
  "awaiting_check",
  "met",
  "not_met",
]);
export type ContextAgentOutcomeState = typeof ContextAgentOutcomeState.Type;

export const ContextAgentBoardOutcome = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: ContextAgentOutcomeState,
  /** What the check said, once it judged the outcome met or not. */
  summary: Schema.NullOr(Schema.String),
});
export type ContextAgentBoardOutcome = typeof ContextAgentBoardOutcome.Type;

export const ContextAgentGoalStatus = Schema.Literals([
  "draft",
  "active",
  "paused",
  "completed",
  "failed",
]);
export type ContextAgentGoalStatus = typeof ContextAgentGoalStatus.Type;

/** Where the Goal's merge into its target branch stands, in the engine's words. */
export const ContextAgentGoalMergeState = Schema.Literals([
  "resolving_conflict",
  "verifying",
  "verify_failed",
  "waiting_worktree",
  "target_moving",
  "awaiting_decision",
  "merged",
  "manual_merge",
  "pull_request_pending",
  "pull_request_created",
  "pull_request_uncertain",
  "pull_request_failed",
  "stopped",
]);
export type ContextAgentGoalMergeState = typeof ContextAgentGoalMergeState.Type;

export const ContextAgentGoalMerge = Schema.Struct({
  state: ContextAgentGoalMergeState,
  /** The pull request, once one was created. */
  url: Schema.NullOr(Schema.String),
  /** The Goal check's note when it failed, or the files in conflict. */
  note: Schema.NullOr(Schema.String),
});
export type ContextAgentGoalMerge = typeof ContextAgentGoalMerge.Type;

/**
 * Whether the board's loop runs well, retries after errors, or stopped after them and waits for a
 * person to restart it.
 */
export const ContextAgentBoardLoop = Schema.Literals(["healthy", "retrying", "stopped"]);
export type ContextAgentBoardLoop = typeof ContextAgentBoardLoop.Type;

/** The conversation's Goal and its Plan as a board. Long texts are cut short. */
export const ContextAgentGoalBoard = Schema.Struct({
  /** Null while the conversation has no Goal, or its Goal could not be read. */
  goal: Schema.NullOr(Schema.Struct({ statement: Schema.String, status: ContextAgentGoalStatus })),
  /** The Goal runs as a kanban board: its loop starts and checks cards. */
  running: Schema.Boolean,
  /** The user paused the Goal: no new card starts; cards already running finish. */
  paused: Schema.Boolean,
  loop: ContextAgentBoardLoop,
  /** The board stopped waking its planner, which met no new outcome several times in a row. */
  plannerStalled: Schema.Boolean,
  /** The branch the Goal merges into; null when it has none. */
  targetBranch: Schema.NullOr(Schema.String),
  merge: ForwardCompatibleNullable(ContextAgentGoalMerge),
  outcomes: ForwardCompatibleArray(ContextAgentBoardOutcome),
  /** In Plan order. */
  cards: ForwardCompatibleArray(ContextAgentBoardCard),
});
export type ContextAgentGoalBoard = typeof ContextAgentGoalBoard.Type;

/** What a card's decision asks a person about, by the engine's kinds. */
export const ContextAgentDecisionKind = Schema.Literals([
  "IntegrationConflict",
  "ImpactUnclear",
  "RetryExhausted",
  "ProtectedBranchMerge",
  "MergeConflict",
  "FileOverlap",
]);
export type ContextAgentDecisionKind = typeof ContextAgentDecisionKind.Type;

/** What a card's decision asks, with the facts the engine saw. File lists are cut short. */
export const ContextAgentDecisionQuestion = Schema.TaggedUnion({
  /** Taking the card into the Goal branch kept conflicting in these files. */
  IntegrationConflict: { files: Schema.Array(Schema.String) },
  /** The planner could not tell how a change of the Goal affects the card. */
  ImpactUnclear: { fromGoalVersion: Schema.Int, toGoalVersion: Schema.Int },
  /** Every attempt of the card failed. */
  RetryExhausted: { attempts: NonNegativeInt },
  /** The Goal would merge into a protected branch, which it never does by itself. */
  ProtectedBranchMerge: { targetBranch: Schema.String, pullRequestAvailable: Schema.Boolean },
  /** Merging the target branch into the Goal branch conflicted in these files. */
  MergeConflict: { targetBranch: Schema.String, files: Schema.Array(Schema.String) },
  /** The card's files overlap a card of another Goal that has not merged yet. */
  FileOverlap: { otherCardId: Schema.String, files: Schema.Array(Schema.String) },
});
export type ContextAgentDecisionQuestion = typeof ContextAgentDecisionQuestion.Type;

/** An answer to a card's decision; which ones a question takes is on the decision. */
export const ContextAgentDecisionChoice = Schema.Literals([
  "resolved",
  "rework",
  "stop",
  "continue",
  "replace",
  "requeue",
  "create_pr",
  "manual_merge",
  "wait",
  "proceed",
]);
export type ContextAgentDecisionChoice = typeof ContextAgentDecisionChoice.Type;

/** A card waiting for a person's decision. */
export const ContextAgentDecision = Schema.Struct({
  requestId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  /** Which facts the question shows; an answer names them, and newer facts refuse it. */
  factsSeq: NonNegativeInt,
  /** The facts changed after the request first asked. */
  factsChanged: Schema.Boolean,
  question: ContextAgentDecisionQuestion,
  /** The answers it takes, in the order to offer them. */
  choices: Schema.Array(ContextAgentDecisionChoice),
  askedAt: IsoDateTime,
});
export type ContextAgentDecision = typeof ContextAgentDecision.Type;

/**
 * A tool call of one of the Goal's agents waiting for a person: the permission review was unsure
 * of it (`review`), or the tool asks on every call (`every_call`).
 */
export const ContextAgentToolApproval = Schema.Struct({
  id: Schema.String,
  /** The board agent asking, as the snapshot's agents carry it. */
  subagentId: Schema.String,
  toolName: Schema.String,
  /** What the call would do, cut short: its command, path or address, or else its arguments. */
  detail: Schema.String,
  /** Why it asks, in the review's words; cut short. */
  reason: Schema.String,
  askedBy: Schema.Literals(["review", "every_call"]),
  askedAt: IsoDateTime,
});
export type ContextAgentToolApproval = typeof ContextAgentToolApproval.Type;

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
  /**
   * The Goal and its cards; null while the conversation has neither a Goal nor a Plan. Left out
   * until the board was first read, and by servers older than it.
   */
  board: Schema.optionalKey(Schema.NullOr(ContextAgentGoalBoard)),
  /** The cards' open decisions, oldest first. Left out until read, and by older servers. */
  decisions: Schema.optionalKey(ForwardCompatibleArray(ContextAgentDecision)),
  /**
   * The Goal's agents' tool calls waiting for a person, oldest first. Left out until read, and by
   * older servers.
   */
  approvals: Schema.optionalKey(ForwardCompatibleArray(ContextAgentToolApproval)),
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

export const ContextAgentReadCardInput = Schema.Struct({
  threadId: ThreadId,
  cardId: Schema.String,
});
export type ContextAgentReadCardInput = typeof ContextAgentReadCardInput.Type;

/** A card's details beyond the board: its task, and where its work is on disk. */
export const ContextAgentCardDetails = Schema.Struct({
  cardId: Schema.String,
  /** A very long one is cut short. */
  description: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  /** The folder the card's tools run in, and its branch; null while the card has no folder. */
  folder: Schema.NullOr(
    Schema.Struct({ path: Schema.String, branch: Schema.NullOr(Schema.String) }),
  ),
});
export type ContextAgentCardDetails = typeof ContextAgentCardDetails.Type;

/** Null when the thread is not a context-agent thread, or its board has no such card. */
export const ContextAgentCardDetailsResult = Schema.NullOr(ContextAgentCardDetails);
export type ContextAgentCardDetailsResult = typeof ContextAgentCardDetailsResult.Type;

/** The context-agent app did not answer a read, or answered something unusable. */
export class ContextAgentReadError extends Schema.TaggedError<ContextAgentReadError>()(
  "ContextAgentReadError",
  { message: Schema.String },
) {}

/**
 * What a client asks of a thread's context-agent board. One RPC carries them all, so each later
 * one is a new case, not a new method to register and authorize.
 */
export const ContextAgentCommand = Schema.TaggedUnion({
  /**
   * A person's message to a board agent. A running agent reads it when one of its tool calls
   * returns; an ended card agent is woken in its conversation, or the message goes to the Goal's
   * planner when its card cannot reopen.
   */
  SendCardAgentMessage: { subagentId: Schema.String, text: Schema.String },
  /** Answers a card's decision for the facts the person saw, as the decision names them. */
  AnswerDecision: {
    requestId: Schema.String,
    goalInstanceId: Schema.String,
    cardId: Schema.String,
    factsSeq: NonNegativeInt,
    kind: ContextAgentDecisionKind,
    choice: ContextAgentDecisionChoice,
  },
  /** Lets a card the planner added while the board ran start. */
  ApproveCard: { cardId: Schema.String },
  /** Takes a card off the Plan; refusing a card that waits for approval is cancelling it. */
  CancelCard: { cardId: Schema.String },
  /** Answers a board agent's tool call that waits for a person. */
  AnswerApproval: { approvalId: Schema.String, approved: Schema.Boolean },
  /** Runs the board's loop again after it stopped on repeated errors. */
  RestartLoop: {},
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
  DecisionAnswered: {},
  CardApproved: {},
  /** `requested`: the card was running, so its cancel waits for the Goal's planner. */
  CardCancelled: { requested: Schema.Boolean },
  ApprovalAnswered: {},
  LoopRestarted: {},
});
export type ContextAgentCommandResult = typeof ContextAgentCommandResult.Type;

/**
 * Why a command did nothing. `unknown_thread`: the thread does not run on context-agent, or not
 * yet. `unreachable`: the app did not answer. The rest are the app's refusals; `refused` is any
 * other.
 */
export class ContextAgentCommandError extends Schema.TaggedError<ContextAgentCommandError>()(
  "ContextAgentCommandError",
  {
    reason: Schema.Literals([
      "unknown_thread",
      "unreachable",
      "agent_not_found",
      // A check or merge that ended, which a message does not wake.
      "agent_finished",
      "empty_message",
      // The decision has newer facts, which the board has read again; the person answers again.
      "facts_changed",
      // Another answer was recorded first.
      "answer_conflict",
      // The decision, card or tool call no longer waits for a person.
      "not_waiting",
      "refused",
    ]),
    message: Schema.String,
  },
) {}

export const ContextAgentSubscribeAttentionInput = Schema.Struct({});
export type ContextAgentSubscribeAttentionInput = typeof ContextAgentSubscribeAttentionInput.Type;

/**
 * Why a context-agent thread's Goal needs the user: a card's new decision, a new card or tool call
 * to approve, or the Goal ended done or failed.
 */
export const ContextAgentAttentionReason = Schema.Literals([
  "decision",
  "approval",
  "completed",
  "failed",
]);
export type ContextAgentAttentionReason = typeof ContextAgentAttentionReason.Type;

/**
 * A context-agent Goal started waiting for the user. The server tells each wait once, as it
 * appears, and brings the thread back from settled first; a client tells the user.
 */
export const ContextAgentAttention = Schema.Struct({
  threadId: ThreadId,
  /** The thread's title when it was told. */
  threadTitle: Schema.String,
  /** The most pressing of the waits it tells, when several appeared at once. */
  reason: ContextAgentAttentionReason,
  /** Names the waits it tells; a client that already told the user about them does not again. */
  key: Schema.String,
});
export type ContextAgentAttention = typeof ContextAgentAttention.Type;

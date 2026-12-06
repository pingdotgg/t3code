import type {
  ContextAgentBoardAgent,
  ContextAgentBoardCard,
  ContextAgentBoardSnapshot,
  ContextAgentCardFailure,
  ContextAgentCardStatus,
  ContextAgentCardStopReason,
  ContextAgentDecisionChoice,
  ContextAgentDecisionKind,
  ContextAgentGoalBoard,
  ContextAgentGoalMergeState,
  ContextAgentOutcomeState,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { msg } from "gt-react";

/**
 * The groups the board's cards are listed in. A card waiting for approval stands apart from its
 * column, since a person has to act on it; the others group by column.
 */
export type BoardCardGroupKey = ContextAgentCardStatus | "approval";

/** Those that wait for a person first, then the work going on, then what waits, then done. */
const GROUP_ORDER: ReadonlyArray<BoardCardGroupKey> = [
  "human_decision",
  "approval",
  "blocked",
  "in_progress",
  "verify",
  "ready",
  "backlog",
  "done",
];

export interface BoardCardGroup {
  readonly key: BoardCardGroupKey;
  /** In Plan order. */
  readonly cards: ReadonlyArray<ContextAgentBoardCard>;
}

const boardCardGroupKey = (card: ContextAgentBoardCard): BoardCardGroupKey =>
  card.approval === null ? card.status : "approval";

/** The board's cards by group, in the groups' order; a group without cards is left out. */
export function groupBoardCards(
  cards: ReadonlyArray<ContextAgentBoardCard>,
): ReadonlyArray<BoardCardGroup> {
  const groups = groupBy(cards, boardCardGroupKey);
  return GROUP_ORDER.flatMap((key) => {
    const grouped = groups[key];
    return grouped === undefined ? [] : [{ key, cards: grouped }];
  });
}

export const BOARD_CARD_GROUP_LABELS = {
  human_decision: msg("Needs a decision", { $context: "group of context-agent board cards" }),
  approval: msg("Waiting for approval", { $context: "group of context-agent board cards" }),
  blocked: msg("Blocked", { $context: "group of context-agent board cards" }),
  in_progress: msg("In progress", { $context: "group of context-agent board cards" }),
  verify: msg("Being checked", { $context: "group of context-agent board cards" }),
  ready: msg("Ready", { $context: "group of context-agent board cards" }),
  backlog: msg("Backlog", { $context: "group of context-agent board cards" }),
  done: msg("Done", { $context: "group of context-agent board cards" }),
} satisfies Record<BoardCardGroupKey, string>;

/** How the Goal stands, as the board's header names it. */
export type GoalBoardState = "done" | "stopped" | "paused" | "running" | "not_running";

export function goalBoardState(board: ContextAgentGoalBoard): GoalBoardState {
  if (board.goal?.status === "completed") return "done";
  if (board.goal?.status === "failed") return "stopped";
  if (board.paused || board.goal?.status === "paused") return "paused";
  return board.running ? "running" : "not_running";
}

export const GOAL_BOARD_STATE_LABELS = {
  done: msg("Done", { $context: "state of a context-agent Goal" }),
  stopped: msg("Stopped", { $context: "state of a context-agent Goal" }),
  paused: msg("Paused", { $context: "state of a context-agent Goal" }),
  running: msg("Running", { $context: "state of a context-agent Goal" }),
  not_running: msg("Not running", { $context: "state of a context-agent Goal" }),
} satisfies Record<GoalBoardState, string>;

export const OUTCOME_STATE_LABELS = {
  unplanned: msg("No card serves it yet", { $context: "state of a context-agent Goal outcome" }),
  in_progress: msg("Its cards are not done", { $context: "state of a context-agent Goal outcome" }),
  awaiting_check: msg("Waiting for a check", { $context: "state of a context-agent Goal outcome" }),
  met: msg("Met", { $context: "state of a context-agent Goal outcome" }),
  not_met: msg("Not met", { $context: "state of a context-agent Goal outcome" }),
} satisfies Record<ContextAgentOutcomeState, string>;

export const CARD_STOP_LABELS = {
  retry_backoff: msg("Trying again soon", { $context: "why a context-agent card stopped" }),
  replan_requested: msg("Being replanned", { $context: "why a context-agent card stopped" }),
  repeated_failure: msg("Failed repeatedly", { $context: "why a context-agent card stopped" }),
  merge_conflict: msg("Merge conflict", { $context: "why a context-agent card stopped" }),
  unreadable: msg("Could not be read", { $context: "why a context-agent card stopped" }),
  goal_changed: msg("The Goal changed", { $context: "why a context-agent card stopped" }),
  upstream_regressed: msg("Found broken later", { $context: "why a context-agent card stopped" }),
} satisfies Record<ContextAgentCardStopReason, string>;

export const CARD_FAILURE_LABELS = {
  agent: msg("The agent's run failed."),
  cut_off: msg("The agent's run was cut off."),
  worktree: msg("Its worktree could not be prepared."),
  verification: msg("Its check did not pass."),
  goal_branch_kept_moving: msg("The Goal branch kept moving during its check."),
  defect: msg("A bug stopped it."),
} satisfies Record<ContextAgentCardFailure, string>;

export const MERGE_STATE_LABELS = {
  resolving_conflict: msg("Resolving merge conflicts"),
  verifying: msg("Checking the Goal branch"),
  verify_failed: msg("The Goal branch check failed"),
  waiting_worktree: msg("Waiting for uncommitted changes in the target branch"),
  target_moving: msg("The target branch kept moving; trying again"),
  awaiting_decision: msg("Waiting for your decision to merge"),
  merged: msg("Merged"),
  manual_merge: msg("Left for you to merge"),
  pull_request_pending: msg("Opening a pull request"),
  pull_request_created: msg("Pull request opened"),
  pull_request_uncertain: msg("Unknown whether the pull request was opened"),
  pull_request_failed: msg("The pull request could not be opened"),
  stopped: msg("The merge stopped"),
} satisfies Record<ContextAgentGoalMergeState, string>;

/**
 * The agent working on or checking the card now, or else the last one that did; null before any.
 * The Goal's own checks and merges belong to no card.
 */
export function cardCurrentAgent(
  card: ContextAgentBoardCard,
  agents: ReadonlyArray<ContextAgentBoardAgent>,
): ContextAgentBoardAgent | null {
  const own = agents
    .filter((agent) => agent.cardId === card.id)
    .toSorted((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
  return own.find((agent) => agent.status === "running") ?? own[0] ?? null;
}

/**
 * How many things wait for a person on the board: open decisions, cards waiting for approval, and
 * the agents' tool calls. Zero before the board was read.
 */
export function boardWaitingCount(snapshot: ContextAgentBoardSnapshot | null | undefined): number {
  if (snapshot == null) return 0;
  const approvalCards = snapshot.board?.cards.filter((card) => card.approval !== null).length ?? 0;
  return (snapshot.decisions?.length ?? 0) + approvalCards + (snapshot.approvals?.length ?? 0);
}

export const DECISION_TITLES = {
  IntegrationConflict: msg("The card conflicts with the Goal branch"),
  ImpactUnclear: msg("The Goal changed; does the card still fit?"),
  RetryExhausted: msg("Every attempt of the card failed"),
  ProtectedBranchMerge: msg("The Goal would merge into a protected branch"),
  MergeConflict: msg("Merging your branch into the Goal branch conflicted"),
  FileOverlap: msg("Another Goal changed the same files"),
} satisfies Record<ContextAgentDecisionKind, string>;

/** What each answer does, as the engine's own page words it. */
const DECISION_CHOICE_LABELS = {
  resolved: msg("I resolved it", { $context: "answer: the person resolved a conflict" }),
  rework: msg("Redo the card", { $context: "answer to a context-agent card's decision" }),
  stop: msg("Stop the card", { $context: "answer to a context-agent card's decision" }),
  continue: msg("Keep the card", { $context: "answer: the card still fits the changed Goal" }),
  replace: msg("Replace it with a new card", {
    $context: "answer to a context-agent card's decision",
  }),
  requeue: msg("Try again", { $context: "answer: put a failed context-agent card back in line" }),
  create_pr: msg("Open a pull request", { $context: "answer to a context-agent merge decision" }),
  manual_merge: msg("I'll merge it myself", {
    $context: "answer to a context-agent merge decision",
  }),
  wait: msg("Wait for the other Goal", {
    $context: "answer: run the card after the other Goal merges",
  }),
  proceed: msg("Go ahead now", { $context: "answer: run the card despite the overlap" }),
} satisfies Record<ContextAgentDecisionChoice, string>;

/** Where an answer does something else for one kind of decision. */
const KIND_CHOICE_LABELS: Partial<
  Record<ContextAgentDecisionKind, Partial<Record<ContextAgentDecisionChoice, string>>>
> = {
  IntegrationConflict: {
    resolved: msg("I resolved it; check again", {
      $context: "answer: the person resolved the card's conflict",
    }),
  },
  MergeConflict: {
    resolved: msg("I resolved it; merge again", {
      $context: "answer: the person resolved the merge conflict",
    }),
    stop: msg("Stop merging by itself", { $context: "answer to a context-agent merge decision" }),
  },
};

export function decisionChoiceLabel(
  kind: ContextAgentDecisionKind,
  choice: ContextAgentDecisionChoice,
): string {
  return KIND_CHOICE_LABELS[kind]?.[choice] ?? DECISION_CHOICE_LABELS[choice];
}

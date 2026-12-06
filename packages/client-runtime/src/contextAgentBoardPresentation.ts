/**
 * How web and mobile present a context-agent thread's Goal board: the cards' groups and the
 * labels of what the board holds, its agents, what becomes of a person's answer, the question
 * before a Goal stops with its thread, and which of the Goal's waits a client already told.
 */
import type {
  ContextAgentAttention,
  ContextAgentAttentionReason,
  ContextAgentBoardAgent,
  ContextAgentBoardAgentRole,
  ContextAgentBoardCard,
  ContextAgentBoardSnapshot,
  ContextAgentCardAgentMessageDelivery,
  ContextAgentCardFailure,
  ContextAgentCardStatus,
  ContextAgentCardStopReason,
  ContextAgentCommandError,
  ContextAgentCommandResult,
  ContextAgentDecisionChoice,
  ContextAgentDecisionKind,
  ContextAgentDecisionQuestion,
  ContextAgentGoalBoard,
  ContextAgentGoalMergeState,
  ContextAgentOutcomeState,
  ContextAgentTranscriptTool,
  EnvironmentId,
  ServerProvider,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import * as Match from "effect/Match";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { threadKey } from "./state/entities.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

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
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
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

/** A file list the board shows in a line; the board cuts long ones short. */
const fileList = (files: ReadonlyArray<string>) => files.join(", ");

/** What a card's decision asks, from the facts the board read. */
export function decisionDetailText(
  question: ContextAgentDecisionQuestion,
  resolve: MFunctionType = mFallback,
): string {
  return Match.valueTags(question, {
    IntegrationConflict: ({ files }) =>
      resolve(
        msg(
          "Its work kept conflicting with the Goal branch in {files}. The merge is left in progress in the card's folder.",
          { files: fileList(files) },
        ),
      ),
    ImpactUnclear: ({ fromGoalVersion, toGoalVersion }) =>
      resolve(
        msg(
          "The planner could not tell what the change from Goal v{from} to v{to} means for this card.",
          { from: fromGoalVersion, to: toGoalVersion },
        ),
      ),
    RetryExhausted: ({ attempts }) =>
      resolve(msg("It failed {attempts} times without finishing.", { attempts })),
    ProtectedBranchMerge: ({ targetBranch, pullRequestAvailable }) =>
      pullRequestAvailable
        ? resolve(
            msg(
              "{branch} is protected, so the Goal never merges into it by itself. Open a pull request, or merge it yourself.",
              { branch: targetBranch },
            ),
          )
        : resolve(
            msg(
              "{branch} is protected, so the Goal never merges into it by itself. No pull request can be opened without the GitHub CLI; the Goal branch stays for you to merge.",
              { branch: targetBranch },
            ),
          ),
    MergeConflict: ({ targetBranch, files }) =>
      resolve(
        msg("Merging {branch} into the Goal branch conflicted in {files}.", {
          branch: targetBranch,
          files: fileList(files),
        }),
      ),
    FileOverlap: ({ otherCardId, files }) =>
      resolve(
        msg(
          "Card {card} of another Goal changed {files} and has not merged yet. Choose which goes first.",
          { card: otherCardId, files: fileList(files) },
        ),
      ),
  });
}

/** What became of a person's answer on the board, or why it did nothing. */
export type BoardCommandOutcome =
  | { readonly _tag: "Done"; readonly result: ContextAgentCommandResult }
  | { readonly _tag: "Failed"; readonly reason: ContextAgentCommandError["reason"] | null };

/** What became of an answer, in a line; null when it needs no words. */
export function boardCommandOutcomeText(
  outcome: BoardCommandOutcome,
  resolve: MFunctionType = mFallback,
): string | null {
  if (outcome._tag === "Done") {
    return outcome.result._tag === "CardCancelled" && outcome.result.requested
      ? resolve(msg("The card is running; the Goal's planner will cancel it."))
      : null;
  }
  return Match.value(outcome.reason).pipe(
    Match.when("unreachable", () => resolve(msg("context-agent did not answer. Try again."))),
    Match.when("facts_changed", () =>
      resolve(msg("The situation changed while you looked. Read it again and choose.")),
    ),
    Match.when("answer_conflict", () => resolve(msg("Another answer was recorded first."))),
    Match.when("not_waiting", () => resolve(msg("This no longer waits for you."))),
    Match.orElse(() => resolve(msg("context-agent refused the answer."))),
  );
}

/** What the agent is for: the card it works on, or what it checks or resolves. */
export function cardAgentTitle(
  agent: ContextAgentBoardAgent,
  resolve: MFunctionType = mFallback,
): string {
  const card = agent.cardTitle ?? agent.cardId ?? agent.name;
  switch (agent.role) {
    case "card":
      return card;
    case "card_verify":
      return resolve(
        msg("Check {card}", { card, $context: "a context-agent agent checking a card" }),
      );
    case "outcome_verify":
    case "goal_verify":
    case "goal_merge":
      return cardAgentRoleLabel(agent.role, resolve);
  }
}

/** The agent's role alone, without the card it belongs to. */
export function cardAgentRoleLabel(
  role: ContextAgentBoardAgentRole,
  resolve: MFunctionType = mFallback,
): string {
  switch (role) {
    case "card":
      return resolve(msg("Card agent", { $context: "a context-agent agent doing a card's work" }));
    case "card_verify":
      return resolve(msg("Card check", { $context: "a context-agent agent checking a card" }));
    case "outcome_verify":
      return resolve(
        msg("Outcome check", { $context: "a context-agent agent checking a Goal outcome" }),
      );
    case "goal_verify":
      return resolve(
        msg("Goal check", { $context: "a context-agent agent checking the Goal branch" }),
      );
    case "goal_merge":
      return resolve(
        msg("Branch conflicts", {
          $context: "a context-agent agent resolving the Goal branch's merge conflicts",
        }),
      );
  }
}

// The order agents take within a group: the agents doing a card's work first.
const ROLE_ORDER = {
  card: 0,
  card_verify: 1,
  outcome_verify: 2,
  goal_verify: 3,
  goal_merge: 4,
} satisfies Record<ContextAgentBoardAgentRole, number>;

const byRoleThenNewest = (left: ContextAgentBoardAgent, right: ContextAgentBoardAgent) =>
  ROLE_ORDER[left.role] - ROLE_ORDER[right.role] ||
  Date.parse(right.startedAt) - Date.parse(left.startedAt);

/** The board's agents, running ones apart from finished ones, each by role and then newest first. */
export function cardAgentsByState(agents: ReadonlyArray<ContextAgentBoardAgent>): {
  readonly running: ReadonlyArray<ContextAgentBoardAgent>;
  readonly finished: ReadonlyArray<ContextAgentBoardAgent>;
} {
  const { running = [], finished = [] } = groupBy([...agents].sort(byRoleThenNewest), (agent) =>
    agent.status === "running" ? "running" : "finished",
  );
  return { running, finished };
}

/** A card's agent wakes on a message after it ends; a check or a merge does not. */
export function cardAgentTakesMessages(agent: ContextAgentBoardAgent): boolean {
  return agent.role === "card" || agent.status === "running";
}

/** What became of a message to a board agent, or why it was not sent. */
export type CardAgentSendOutcome =
  | { readonly _tag: "Sent"; readonly delivery: ContextAgentCardAgentMessageDelivery }
  | { readonly _tag: "Failed"; readonly reason: ContextAgentCommandError["reason"] | null };

export function cardAgentSendOutcomeText(
  outcome: CardAgentSendOutcome,
  resolve: MFunctionType = mFallback,
): string {
  if (outcome._tag === "Sent") {
    switch (outcome.delivery) {
      case "queued":
        return resolve(msg("Queued. The agent reads it when its current tool call returns."));
      case "card_reopened":
        return resolve(msg("The card was reopened. The agent continues from your message."));
      case "sent_to_planner":
        return resolve(msg("The card cannot reopen, so your message went to the Goal's planner."));
    }
  }
  switch (outcome.reason) {
    case "unknown_thread":
      return resolve(msg("This thread does not run on context-agent yet."));
    case "unreachable":
      return resolve(msg("context-agent did not answer. Try again."));
    case "agent_not_found":
      return resolve(msg("context-agent no longer knows this agent."));
    case "agent_finished":
      return resolve(msg("This agent has ended, and a message does not wake it."));
    case "empty_message":
      return resolve(msg("Write a message first."));
    // Refusals of answers, which a message does not get.
    case "facts_changed":
    case "answer_conflict":
    case "not_waiting":
    case "refused":
      return resolve(msg("context-agent refused the message."));
    case null:
      return resolve(msg("Could not send the message."));
  }
}

export function transcriptToolStateLabel(
  state: ContextAgentTranscriptTool["state"],
  resolve: MFunctionType = mFallback,
): string {
  switch (state) {
    case "running":
      return resolve(msg("Running", { $context: "state of a tool call" }));
    case "done":
      return resolve(msg("Done", { $context: "state of a tool call" }));
    case "failed":
      return resolve(msg("Failed", { $context: "state of a tool call" }));
  }
}

/**
 * Whether a person archiving, settling or deleting the thread stops a Goal that has not finished.
 * Only context-agent stops its Goal then (the server's ThreadClosedReactor), so a thread on any
 * other provider is never asked about. `driver` reads the thread's provider, only for a thread
 * whose Goal has not finished.
 */
export function goalStopsWithThread(
  thread: Pick<EnvironmentThreadShell, "goal">,
  driver: () => ServerProvider["driver"] | undefined,
): boolean {
  if (thread.goal == null || thread.goal.status === "complete") return false;
  return driver() === "contextAgent";
}

/** What a person does that puts a thread away and stops its Goal. */
export type GoalStopAction = "archive" | "settle" | "delete";

/** The question to ask before an archive, settle or delete stops the thread's Goal. */
export function goalStopQuestion(
  threadTitle: string,
  action: GoalStopAction,
  resolve: MFunctionType = mFallback,
): { readonly title: string; readonly message: string } {
  const title = threadTitle;
  switch (action) {
    case "archive":
      return {
        title: resolve(msg('Archive thread "{title}"?', { title })),
        message: resolve(
          msg(
            "This also stops its Goal. Unarchiving the thread later brings the thread back, but not its Goal.",
          ),
        ),
      };
    case "settle":
      return {
        title: resolve(msg('Settle thread "{title}"?', { title })),
        message: resolve(
          msg(
            "This also stops its Goal. Un-settling the thread later brings the thread back, but not its Goal.",
          ),
        ),
      };
    case "delete":
      return {
        title: resolve(msg('Delete thread "{title}"?', { title })),
        message: resolve(msg("This also stops its Goal.")),
      };
  }
}

/** The sentence a delete confirmation adds when deleting `count` threads stops a Goal. */
export function goalStopDeleteSentence(count: number, resolve: MFunctionType = mFallback): string {
  return count === 1
    ? resolve(msg("This also stops its Goal."))
    : resolve(msg("This also stops the Goals running in these threads."));
}

export const GOAL_ATTENTION_TITLES = {
  decision: msg("Decision needed", {
    $context: "notification: a context-agent Goal asks a person",
  }),
  approval: msg("Approval needed"),
  completed: msg("Goal completed", { $context: "notification about a context-agent Goal" }),
  failed: msg("Goal failed", { $context: "notification about a context-agent Goal" }),
} satisfies Record<ContextAgentAttentionReason, string>;

/**
 * Whether an attention is new to this app: the same waits of a thread are told once, even when
 * the subscription reads its last value again after a reconnect.
 */
export function createGoalAttentionGate() {
  const told = new Set<string>();
  return (environmentId: EnvironmentId, attention: ContextAgentAttention): boolean => {
    const key = `${threadKey({ environmentId, threadId: attention.threadId })}:${attention.key}`;
    if (told.has(key)) return false;
    told.add(key);
    return true;
  };
}

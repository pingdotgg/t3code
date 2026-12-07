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
import { mFallback, msg, type M, type Msg } from "gt-i18n";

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
  human_decision: msg({ context: "group of context-agent board cards" })`Needs a decision`,
  approval: msg({ context: "group of context-agent board cards" })`Waiting for approval`,
  blocked: msg({ context: "group of context-agent board cards" })`Blocked`,
  in_progress: msg({ context: "group of context-agent board cards" })`In progress`,
  verify: msg({ context: "group of context-agent board cards" })`Being checked`,
  ready: msg({ context: "group of context-agent board cards" })`Ready`,
  backlog: msg({ context: "group of context-agent board cards" })`Backlog`,
  done: msg({ context: "group of context-agent board cards" })`Done`,
} satisfies Record<BoardCardGroupKey, string | Msg>;

/** How the Goal stands, as the board's header names it. */
export type GoalBoardState = "done" | "stopped" | "paused" | "running" | "not_running";

export function goalBoardState(board: ContextAgentGoalBoard): GoalBoardState {
  if (board.goal?.status === "completed") return "done";
  if (board.goal?.status === "failed") return "stopped";
  if (board.paused || board.goal?.status === "paused") return "paused";
  return board.running ? "running" : "not_running";
}

export const GOAL_BOARD_STATE_LABELS = {
  done: msg({ context: "state of a context-agent Goal" })`Done`,
  stopped: msg({ context: "state of a context-agent Goal" })`Stopped`,
  paused: msg({ context: "state of a context-agent Goal" })`Paused`,
  running: msg({ context: "state of a context-agent Goal" })`Running`,
  not_running: msg({ context: "state of a context-agent Goal" })`Not running`,
} satisfies Record<GoalBoardState, string | Msg>;

export const OUTCOME_STATE_LABELS = {
  unplanned: msg({ context: "state of a context-agent Goal outcome" })`No card serves it yet`,
  in_progress: msg({ context: "state of a context-agent Goal outcome" })`Its cards are not done`,
  awaiting_check: msg({ context: "state of a context-agent Goal outcome" })`Waiting for a check`,
  met: msg({ context: "state of a context-agent Goal outcome" })`Met`,
  not_met: msg({ context: "state of a context-agent Goal outcome" })`Not met`,
} satisfies Record<ContextAgentOutcomeState, string | Msg>;

export const CARD_STOP_LABELS = {
  retry_backoff: msg({ context: "why a context-agent card stopped" })`Trying again soon`,
  replan_requested: msg({ context: "why a context-agent card stopped" })`Being replanned`,
  repeated_failure: msg({ context: "why a context-agent card stopped" })`Failed repeatedly`,
  merge_conflict: msg({ context: "why a context-agent card stopped" })`Merge conflict`,
  unreadable: msg({ context: "why a context-agent card stopped" })`Could not be read`,
  goal_changed: msg({ context: "why a context-agent card stopped" })`The Goal changed`,
  upstream_regressed: msg({ context: "why a context-agent card stopped" })`Found broken later`,
} satisfies Record<ContextAgentCardStopReason, string | Msg>;

export const CARD_FAILURE_LABELS = {
  agent: msg("The agent's run failed."),
  cut_off: msg("The agent's run was cut off."),
  worktree: msg("Its worktree could not be prepared."),
  verification: msg("Its check did not pass."),
  goal_branch_kept_moving: msg("The Goal branch kept moving during its check."),
  defect: msg("A bug stopped it."),
} satisfies Record<ContextAgentCardFailure, string | Msg>;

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
} satisfies Record<ContextAgentGoalMergeState, string | Msg>;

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
} satisfies Record<ContextAgentDecisionKind, string | Msg>;

/** What each answer does, as the engine's own page words it. */
const DECISION_CHOICE_LABELS = {
  resolved: msg({ context: "answer: the person resolved a conflict" })`I resolved it`,
  rework: msg({ context: "answer to a context-agent card's decision" })`Redo the card`,
  stop: msg({ context: "answer to a context-agent card's decision" })`Stop the card`,
  continue: msg({ context: "answer: the card still fits the changed Goal" })`Keep the card`,
  replace: msg({
    context: "answer to a context-agent card's decision",
  })`Replace it with a new card`,
  requeue: msg({ context: "answer: put a failed context-agent card back in line" })`Try again`,
  create_pr: msg({ context: "answer to a context-agent merge decision" })`Open a pull request`,
  manual_merge: msg({ context: "answer to a context-agent merge decision" })`I'll merge it myself`,
  wait: msg({
    context: "answer: run the card after the other Goal merges",
  })`Wait for the other Goal`,
  proceed: msg({ context: "answer: run the card despite the overlap" })`Go ahead now`,
} satisfies Record<ContextAgentDecisionChoice, string | Msg>;

/** Where an answer does something else for one kind of decision. */
const KIND_CHOICE_LABELS: Partial<
  Record<ContextAgentDecisionKind, Partial<Record<ContextAgentDecisionChoice, string | Msg>>>
> = {
  IntegrationConflict: {
    resolved: msg({
      context: "answer: the person resolved the card's conflict",
    })`I resolved it; check again`,
  },
  MergeConflict: {
    resolved: msg({
      context: "answer: the person resolved the merge conflict",
    })`I resolved it; merge again`,
    stop: msg({ context: "answer to a context-agent merge decision" })`Stop merging by itself`,
  },
};

export function decisionChoiceLabel(
  kind: ContextAgentDecisionKind,
  choice: ContextAgentDecisionChoice,
): string | Msg {
  return KIND_CHOICE_LABELS[kind]?.[choice] ?? DECISION_CHOICE_LABELS[choice];
}

/** A file list the board shows in a line; the board cuts long ones short. */
const fileList = (files: ReadonlyArray<string>) => files.join(", ");

/** What a card's decision asks, from the facts the board read. */
export function decisionDetailText(
  question: ContextAgentDecisionQuestion,
  resolve: M = mFallback,
): string {
  return Match.valueTags(question, {
    IntegrationConflict: ({ files }) =>
      resolve(
        msg`Its work kept conflicting with the Goal branch in ${{ files: fileList(files) }}. The merge is left in progress in the card's folder.`,
      ),
    ImpactUnclear: ({ fromGoalVersion, toGoalVersion }) =>
      resolve(
        msg`The planner could not tell what the change from Goal v${{ from: fromGoalVersion }} to v${{ to: toGoalVersion }} means for this card.`,
      ),
    RetryExhausted: ({ attempts }) =>
      resolve(msg`It failed ${{ attempts }} times without finishing.`),
    ProtectedBranchMerge: ({ targetBranch, pullRequestAvailable }) =>
      pullRequestAvailable
        ? resolve(
            msg`${{ branch: targetBranch }} is protected, so the Goal never merges into it by itself. Open a pull request, or merge it yourself.`,
          )
        : resolve(
            msg`${{ branch: targetBranch }} is protected, so the Goal never merges into it by itself. No pull request can be opened without the GitHub CLI; the Goal branch stays for you to merge.`,
          ),
    MergeConflict: ({ targetBranch, files }) =>
      resolve(
        msg`Merging ${{ branch: targetBranch }} into the Goal branch conflicted in ${{ files: fileList(files) }}.`,
      ),
    FileOverlap: ({ otherCardId, files }) =>
      resolve(
        msg`Card ${{ card: otherCardId }} of another Goal changed ${{ files: fileList(files) }} and has not merged yet. Choose which goes first.`,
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
  resolve: M = mFallback,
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
export function cardAgentTitle(agent: ContextAgentBoardAgent, resolve: M = mFallback): string {
  const card = agent.cardTitle ?? agent.cardId ?? agent.name;
  switch (agent.role) {
    case "card":
      return card;
    case "card_verify":
      return resolve(msg({ context: "a context-agent agent checking a card" })`Check ${{ card }}`);
    case "outcome_verify":
    case "goal_verify":
    case "goal_merge":
      return cardAgentRoleLabel(agent.role, resolve);
  }
}

/** The agent's role alone, without the card it belongs to. */
export function cardAgentRoleLabel(
  role: ContextAgentBoardAgentRole,
  resolve: M = mFallback,
): string {
  switch (role) {
    case "card":
      return resolve(msg({ context: "a context-agent agent doing a card's work" })`Card agent`);
    case "card_verify":
      return resolve(msg({ context: "a context-agent agent checking a card" })`Card check`);
    case "outcome_verify":
      return resolve(
        msg({ context: "a context-agent agent checking a Goal outcome" })`Outcome check`,
      );
    case "goal_verify":
      return resolve(
        msg({ context: "a context-agent agent checking the Goal branch" })`Goal check`,
      );
    case "goal_merge":
      return resolve(
        msg({
          context: "a context-agent agent resolving the Goal branch's merge conflicts",
        })`Branch conflicts`,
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
  resolve: M = mFallback,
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
  resolve: M = mFallback,
): string {
  switch (state) {
    case "running":
      return resolve(msg({ context: "state of a tool call" })`Running`);
    case "done":
      return resolve(msg({ context: "state of a tool call" })`Done`);
    case "failed":
      return resolve(msg({ context: "state of a tool call" })`Failed`);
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
  resolve: M = mFallback,
): { readonly title: string; readonly message: string } {
  const title = threadTitle;
  switch (action) {
    case "archive":
      return {
        title: resolve(msg`Archive thread "${{ title }}"?`),
        message: resolve(
          msg(
            "This also stops its Goal. Unarchiving the thread later brings the thread back, but not its Goal.",
          ),
        ),
      };
    case "settle":
      return {
        title: resolve(msg`Settle thread "${{ title }}"?`),
        message: resolve(
          msg(
            "This also stops its Goal. Un-settling the thread later brings the thread back, but not its Goal.",
          ),
        ),
      };
    case "delete":
      return {
        title: resolve(msg`Delete thread "${{ title }}"?`),
        message: resolve(msg("This also stops its Goal.")),
      };
  }
}

/** The sentence a delete confirmation adds when deleting `count` threads stops a Goal. */
export function goalStopDeleteSentence(count: number, resolve: M = mFallback): string {
  return count === 1
    ? resolve(msg("This also stops its Goal."))
    : resolve(msg("This also stops the Goals running in these threads."));
}

export const GOAL_ATTENTION_TITLES = {
  decision: msg({ context: "notification: a context-agent Goal asks a person" })`Decision needed`,
  approval: msg("Approval needed"),
  completed: msg({ context: "notification about a context-agent Goal" })`Goal completed`,
  failed: msg({ context: "notification about a context-agent Goal" })`Goal failed`,
} satisfies Record<ContextAgentAttentionReason, string | Msg>;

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

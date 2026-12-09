import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage, type ThreadPullRequestLink } from "@t3tools/contracts";

import type { KanbanCardKey, KanbanCardOverride, KanbanManualCard } from "./kanbanStore";

/** NoeHarness kanban: the home page's columns, in display order. Ids are stored, never rename. */
export const KANBAN_COLUMNS = [
  "backlog",
  "in_progress",
  "your_turn",
  "need_review",
  "to_review",
  "waiting",
  "done",
] as const;
export type KanbanColumnId = (typeof KANBAN_COLUMNS)[number];

/** Done keeps settled threads and merged requests this long, so the column stays short. */
export const KANBAN_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export function isKanbanColumnId(value: unknown): value is KanbanColumnId {
  return typeof value === "string" && (KANBAN_COLUMNS as readonly string[]).includes(value);
}

type KanbanThread = Pick<
  EnvironmentThreadShell,
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "settledOverride"
  | "settledAt"
  | "snoozedUntil"
  | "snoozedAt"
  | "pullRequests"
  | "latestRun"
  | "lastVisitedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
  | "pendingBackgroundTasks"
  | "updatedAt"
> &
  Parameters<typeof effectiveSnoozed>[0];

function withinDoneWindow(iso: string | null | undefined, nowMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return !Number.isNaN(ms) && nowMs - ms <= KANBAN_DONE_WINDOW_MS;
}

/** The thread's open merge request, if any: its own or a colleague's it reviews. */
export function openPullRequestOf(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ThreadPullRequestLink | null {
  return links.find((link) => link.snapshot?.state === "open") ?? null;
}

/**
 * A finished run the user has not looked at since. Unlike the sidebar's dot, a thread never
 * opened counts too: a run it finished is still a reply nobody read.
 */
export function hasUnseenKanbanReply(
  thread: Pick<KanbanThread, "latestRun" | "lastVisitedAt">,
): boolean {
  if (hasUnseenCompletion(thread)) return true;
  const run = thread.latestRun;
  return (
    thread.lastVisitedAt === null &&
    !!run?.completedAt &&
    run.status !== "interrupted" &&
    run.status !== "cancelled"
  );
}

/**
 * A drag holds until the thread finishes a newer run or its merge request merges after it; then
 * its state places the card again.
 */
function overrideStillHolds(override: KanbanCardOverride, thread: KanbanThread | null): boolean {
  // Drags saved before placedAt existed keep holding.
  if (override.placedAt === undefined || thread === null) return true;
  const placedAt = Date.parse(override.placedAt);
  const completedAt = thread.latestRun?.completedAt;
  if (completedAt && Date.parse(completedAt) > placedAt) return false;
  const mergedAt = thread.pullRequests.find((link) => link.snapshot?.state === "merged")?.snapshot
    ?.mergedAt;
  return !mergedAt || Date.parse(mergedAt) <= placedAt;
}

/**
 * Where a thread sits on the board when nothing was dragged by hand, or null when it has no card:
 * archived, deleted, a subagent or side chat, or done for longer than the Done window.
 */
export function resolveThreadKanbanColumn(
  thread: KanbanThread,
  now: string,
  /** Whether an open request is a colleague's, which goes to To review instead of Need review. */
  isColleaguePullRequest: (link: ThreadPullRequestLink) => boolean = () => false,
): KanbanColumnId | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  const nowMs = Date.parse(now);
  if (thread.settledOverride === "settled") {
    return withinDoneWindow(thread.settledAt, nowMs) ? "done" : null;
  }
  const status = resolveThreadListRowStatus(thread);
  if (
    status === "approval" ||
    status === "input" ||
    status === "request" ||
    status === "failed" ||
    status === "limited"
  ) {
    return "your_turn";
  }
  if (status === "working" || status === "preparing" || status === "waiting") {
    return "in_progress";
  }
  // A finished run nobody opened yet, such as a reply to new merge request feedback.
  if (hasUnseenKanbanReply(thread)) return "your_turn";
  if (effectiveSnoozed(thread, { now })) return "waiting";
  const open = openPullRequestOf(thread.pullRequests);
  if (open !== null) return isColleaguePullRequest(open) ? "to_review" : "need_review";
  const merged = thread.pullRequests.find((link) => link.snapshot?.state === "merged");
  if (merged !== undefined) {
    return withinDoneWindow(merged.snapshot?.mergedAt ?? merged.snapshot?.syncedAt, nowMs)
      ? "done"
      : null;
  }
  return "in_progress";
}

const TASK_TITLE = /^\s*\[T(\d+)\]\s*/;

/** A task the coordinator launched is titled `[T<n>] summary`; this splits the number off. */
export function splitKanbanTaskTitle(title: string): {
  readonly task: number | null;
  readonly text: string;
} {
  const match = TASK_TITLE.exec(title);
  if (match === null) return { task: null, text: title };
  return { task: Number(match[1]), text: title.slice(match[0].length) || title };
}

/** The number the next coordinator task takes: one above the highest `[T<n>]` title, else 0. */
export function nextKanbanTaskNumber(titles: Iterable<string>): number {
  let highest = -1;
  for (const title of titles) {
    const { task } = splitKanbanTaskTitle(title);
    if (task !== null && task > highest) highest = task;
  }
  return highest + 1;
}

/** An open request someone asked the user to review, before any thread works on it. */
export interface KanbanReviewRequest {
  readonly url: string;
  readonly updatedAt: string;
}

export interface KanbanBoardCard<T, R extends KanbanReviewRequest = KanbanReviewRequest> {
  readonly key: KanbanCardKey;
  readonly column: KanbanColumnId;
  /** The card written by hand, if it is one. */
  readonly manual: KanbanManualCard | null;
  /** The thread the card shows, if it has one and the thread is loaded. */
  readonly thread: T | null;
  /** The review request the card shows, when no thread or card covers it yet. */
  readonly review: R | null;
  /** The column comes from a drag, not from the thread's state. */
  readonly placedByHand: boolean;
  readonly sortAt: string;
}

export interface KanbanBoard<T, R extends KanbanReviewRequest = KanbanReviewRequest> {
  readonly columns: Readonly<Record<KanbanColumnId, ReadonlyArray<KanbanBoardCard<T, R>>>>;
  readonly archived: ReadonlyArray<KanbanBoardCard<T, R>>;
}

/**
 * Lays out the board: one card per manual card (following its thread once it has one) and one
 * per other listed thread. A dragged column wins over the state; archived cards leave the board.
 */
export function buildKanbanBoard<
  T extends KanbanThread,
  R extends KanbanReviewRequest = KanbanReviewRequest,
>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly threadKeyOf: (thread: T) => string;
  readonly cards: ReadonlyArray<KanbanManualCard>;
  readonly overrides: Readonly<Record<string, KanbanCardOverride>>;
  readonly now: string;
  /** Threads that never get a card, such as the coordinator's own. */
  readonly hiddenThreadKeys?: ReadonlySet<string>;
  readonly isColleaguePullRequest?: (thread: T, link: ThreadPullRequestLink) => boolean;
  readonly reviewRequests?: ReadonlyArray<R>;
}): KanbanBoard<T, R> {
  const threadsByKey = new Map(input.threads.map((thread) => [input.threadKeyOf(thread), thread]));
  const claimed = new Set<string>();
  const entries: Array<{ card: KanbanBoardCard<T, R>; archived: boolean }> = [];
  const columnOf = (thread: T) =>
    resolveThreadKanbanColumn(
      thread,
      input.now,
      (link) => input.isColleaguePullRequest?.(thread, link) ?? false,
    );

  const place = (
    key: KanbanCardKey,
    manual: KanbanManualCard | null,
    thread: T | null,
    stateColumn: KanbanColumnId | null,
    sortAt: string,
    review: R | null = null,
  ) => {
    const override = input.overrides[key];
    const handColumn =
      override?.column !== undefined && overrideStillHolds(override, thread)
        ? override.column
        : undefined;
    const column = handColumn ?? stateColumn;
    if (column === null) return;
    entries.push({
      card: {
        key,
        column,
        manual,
        thread,
        review,
        placedByHand: handColumn !== undefined,
        sortAt,
      },
      // A card archived with its thread comes back when the thread is restored elsewhere.
      archived:
        override?.archivedAt !== undefined &&
        !(override.archivedTitle !== undefined && thread !== null && thread.archivedAt === null),
    });
  };

  for (const manual of input.cards) {
    const thread = manual.threadKey === null ? null : (threadsByKey.get(manual.threadKey) ?? null);
    if (manual.threadKey !== null) claimed.add(manual.threadKey);
    // A deleted or archived thread leaves its card where the card was before it started.
    const stateColumn = thread === null ? "backlog" : (columnOf(thread) ?? "done");
    place(`card:${manual.id}`, manual, thread, stateColumn, thread?.updatedAt ?? manual.createdAt);
  }
  for (const [threadKey, thread] of threadsByKey) {
    if (claimed.has(threadKey) || input.hiddenThreadKeys?.has(threadKey)) continue;
    const stateColumn = columnOf(thread);
    // Archived or deleted threads never come back by hand placement.
    if (stateColumn === null && (thread.archivedAt !== null || thread.deletedAt !== null)) continue;
    if (stateColumn === null && !isListedThreadLineage(thread.lineage)) continue;
    place(`thread:${threadKey}`, null, thread, stateColumn, thread.updatedAt);
  }
  // A request already worked on in a thread, or copied onto a card, shows there instead.
  const coveredUrls = new Set([
    ...input.threads.flatMap((thread) => thread.pullRequests.map((link) => link.url)),
    ...input.cards.flatMap((card) => (card.mergeRequestUrl === null ? [] : [card.mergeRequestUrl])),
  ]);
  for (const review of input.reviewRequests ?? []) {
    if (coveredUrls.has(review.url)) continue;
    place(`review:${review.url}`, null, null, "to_review", review.updatedAt, review);
  }

  const columns = Object.fromEntries(
    KANBAN_COLUMNS.map((column) => [column, [] as KanbanBoardCard<T, R>[]]),
  ) as Record<KanbanColumnId, KanbanBoardCard<T, R>[]>;
  const archived: KanbanBoardCard<T, R>[] = [];
  for (const { card, archived: isArchived } of entries) {
    (isArchived ? archived : columns[card.column]).push(card);
  }
  const newestFirst = (a: KanbanBoardCard<T, R>, b: KanbanBoardCard<T, R>) =>
    b.sortAt.localeCompare(a.sortAt);
  for (const column of KANBAN_COLUMNS) columns[column].sort(newestFirst);
  archived.sort(newestFirst);
  return { columns, archived };
}

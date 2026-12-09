import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { threadIssueKeysEqual, type ThreadIssueKey } from "@t3tools/contracts";

import type { SidebarThreadSummary } from "../../types";
import { idleDays, sortBoardItems, type BoardItem } from "../issue/issueBoard.logic";
import type { SprintLane } from "./mySprint.logic";
import { filterNeedsYou, requestParentKeyOf } from "./needsYou.logic";
import { needsYouThreads } from "./persistentRail.logic";

/** Each group of the Today strip names at most this many; its count says how many there are. */
export const TODAY_CHIP_LIMIT = 3;

/** What the strip reads off a sprint item: its board fields and its tracker key. */
export type TodayEntry = BoardItem & ThreadIssueKey;

export interface TodayItem<T> {
  readonly item: T;
  /** A thread linked to the item is at work on it. */
  readonly running: boolean;
  /** Whole days since the item last changed, when it has sat long enough to be called stale. */
  readonly idle: number | null;
}

export interface TodayGroup<C> {
  readonly count: number;
  readonly chips: ReadonlyArray<C>;
}

export interface TodayGroups<T> {
  /** In-progress items. */
  readonly now: TodayGroup<TodayItem<T>>;
  /** The sprint project's threads that need the user. */
  readonly waiting: TodayGroup<SidebarThreadSummary>;
  /** Not-started items, by priority. */
  readonly next: TodayGroup<TodayItem<T>>;
  /** In-progress items unchanged for the board's idle threshold, longest first. */
  readonly stale: TodayGroup<TodayItem<T>>;
  readonly empty: boolean;
}

function group<C>(all: ReadonlyArray<C>, limit: number): TodayGroup<C> {
  return { count: all.length, chips: all.slice(0, limit) };
}

const threadKey = (thread: SidebarThreadSummary) => `${thread.environmentId}:${thread.id}`;

/** A thread whose agent is at work: preparing or running a turn. */
export function isAtWork(thread: SidebarThreadSummary): boolean {
  const status = resolveThreadListRowStatus(thread);
  return status === "working" || status === "preparing";
}

/**
 * The Today strip's four groups from the sprint's lanes and the project's threads. Lanes are
 * classed by their board column's kind, as the board's own idle cue is.
 */
export function todayGroups<T extends TodayEntry>(input: {
  readonly lanes: ReadonlyArray<SprintLane<T>>;
  readonly threads: ReadonlyArray<SidebarThreadSummary>;
  readonly localLastVisitedAtByKey: Readonly<Record<string, string>>;
  readonly now: number;
  readonly project: { readonly environmentId: string; readonly projectId: string };
  /** How many chips each group names; the page names them all. */
  readonly limit?: number;
}): TodayGroups<T> {
  const { lanes, now, project, limit = TODAY_CHIP_LIMIT } = input;
  const live = input.threads.filter(
    (thread) => thread.archivedAt === null && thread.deletedAt === null,
  );
  // An item links to threads by its tracker key, so a thread in any project can be at work on it.
  const working = live.filter(isAtWork);
  const threads = live.filter(
    (thread) =>
      thread.environmentId === project.environmentId && thread.projectId === project.projectId,
  );
  const itemsOf = (kind: "incoming" | "in-progress") =>
    lanes
      .filter((lane) => lane.column.kind === kind)
      .flatMap((lane) => lane.items.map((placement) => placement.item));
  const present = (item: T): TodayItem<T> => ({
    item,
    running: working.some((thread) =>
      (thread.issues ?? []).some((link) => threadIssueKeysEqual(link, item)),
    ),
    idle: idleDays(item.updatedAt, now),
  });

  const inProgress = sortBoardItems(itemsOf("in-progress"), "priority").map(present);
  const next = sortBoardItems(itemsOf("incoming"), "priority").map(present);
  const stale = inProgress
    .filter((entry) => entry.idle !== null)
    .toSorted((left, right) => (right.idle ?? 0) - (left.idle ?? 0));

  const needing = filterNeedsYou(
    needsYouThreads(threads, input.localLastVisitedAtByKey, new Date(now).toISOString()),
    "all",
  );
  const needingKeys = new Set(needing.map(threadKey));
  // A subagent or delegated task under a thread that needs the user is the same request.
  const waiting = needing
    .filter((thread) => {
      const parent = requestParentKeyOf(thread);
      return parent === null || !needingKeys.has(parent);
    })
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  return {
    now: group(inProgress, limit),
    waiting: group(waiting, limit),
    next: group(next, limit),
    stale: group(stale, limit),
    empty: inProgress.length === 0 && waiting.length === 0 && next.length === 0,
  };
}

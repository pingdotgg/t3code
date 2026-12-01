import {
  type BoardCard,
  type BoardCardSummary,
  blockerHolds,
  blockersOf,
} from "@t3tools/contracts";

import { dayKey } from "./board.logic";

type EnvironmentCard = Pick<
  BoardCard,
  "id" | "column" | "blockedBy" | "archivedAt" | "draft" | "parentCardId"
> & { readonly environmentId: string };

/** Ids only mean something inside one board, so cards are told apart by both. */
const keyOf = (card: { readonly environmentId: string; readonly id: string }) =>
  `${card.environmentId}|${card.id}`;

/**
 * The unfinished cards that would free the most waiting work: a waiting task counts toward a
 * blocker only when that blocker is the last one still holding it back, by the board's own rule
 * (`blockerHolds`), counting what its requirement waits on too. Most first; ties keep the board's
 * order.
 */
export function unlockLeaders<T extends EnvironmentCard>(
  cards: ReadonlyArray<T>,
  limit = 3,
  /** The whole board, for blockers outside the cards shown (another module's requirement). */
  context: ReadonlyArray<T> = cards,
): Array<{ readonly card: T; readonly unlocks: Array<T> }> {
  const live = cards.filter((card) => card.archivedAt === null && !card.draft);
  const byKey = new Map(
    context
      .filter((card) => card.archivedAt === null && !card.draft)
      .map((card) => [keyOf(card), card]),
  );
  const boards = new Map<string, Array<T>>();
  for (const card of context) {
    const board = boards.get(card.environmentId);
    if (board === undefined) boards.set(card.environmentId, [card]);
    else board.push(card);
  }
  const unlocks = new Map<string, Array<T>>();
  for (const card of live) {
    // Started work is unlocked already.
    if (card.column !== "todo") continue;
    const board = boards.get(card.environmentId) ?? [];
    const find = (id: string) => byKey.get(keyOf({ environmentId: card.environmentId, id }));
    const holding = blockersOf(card, { get: find })
      .map(find)
      .filter((blocker) => blocker !== undefined && blockerHolds(blocker, board));
    const [last] = holding;
    if (holding.length !== 1 || last === undefined) continue;
    unlocks.set(keyOf(last), [...(unlocks.get(keyOf(last)) ?? []), card]);
  }
  return live
    .flatMap((card) => {
      const freed = unlocks.get(keyOf(card));
      return freed === undefined ? [] : [{ card, unlocks: freed }];
    })
    .toSorted((a, b) => b.unlocks.length - a.unlocks.length)
    .slice(0, limit);
}

/**
 * Tasks an agent added on its own, newest first, each with where it was found: the task being
 * worked on at the time, else its requirement. One can be taken back until someone starts it.
 */
export function agentAddedTasks<
  T extends EnvironmentCard &
    Pick<BoardCard, "addedByAgent" | "originCardId" | "threadIds" | "createdAt" | "startedAt">,
>(
  cards: ReadonlyArray<T>,
): Array<{ readonly card: T; readonly foundIn: T | null; readonly undoable: boolean }> {
  const byKey = new Map(cards.map((card) => [keyOf(card), card]));
  const find = (environmentId: string, id: string | null) =>
    id === null ? null : (byKey.get(keyOf({ environmentId, id })) ?? null);
  return (
    cards
      // Finished ones need no second look.
      .filter(
        (card) =>
          card.archivedAt === null && !card.draft && card.addedByAgent && card.column !== "done",
      )
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((card) => ({
        card,
        foundIn:
          find(card.environmentId, card.originCardId) ??
          find(card.environmentId, card.parentCardId),
        undoable: card.column === "todo" && card.threadIds.length === 0 && card.startedAt === null,
      }))
  );
}

/** A working thread quiet for this long may be stuck; the overview says so. */
export const STALE_THREAD_MINUTES = 30;

/** Whole minutes since a working thread last changed, once that passes the stale mark; else null. */
export function staleMinutes(updatedAt: string, now: Date): number | null {
  const minutes = Math.floor((now.getTime() - Date.parse(updatedAt)) / 60_000);
  return minutes >= STALE_THREAD_MINUTES ? minutes : null;
}

/** `count` local days ending `skip` days before today, oldest first. */
export function pastDays(now: Date, count: number, skip = 0): Array<string> {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(now);
    date.setDate(date.getDate() - skip - (count - 1 - index));
    return dayKey(date);
  });
}

/** Cards finished on the given days and on the days before them, and the change between. */
export function finishedDelta(
  cards: ReadonlyArray<Pick<BoardCard, "column" | "completedAt">>,
  dayOf: (iso: string) => string,
  days: ReadonlyArray<string>,
  previousDays: ReadonlyArray<string>,
): { readonly current: number; readonly previous: number; readonly delta: number } {
  const count = (within: ReadonlyArray<string>) =>
    cards.filter(
      (card) =>
        card.column === "done" &&
        card.completedAt !== null &&
        within.includes(dayOf(card.completedAt)),
    ).length;
  const current = count(days);
  const previous = count(previousDays);
  return { current, previous, delta: current - previous };
}

/**
 * The summary written when the card was last finished, or null. Finishing writes its summary at
 * the moment it sets `completedAt`, and reopening clears `completedAt`, so an older summary
 * belongs to an earlier round and its facts and follow-ups no longer hold.
 */
export function summaryOfCompletion<S extends Pick<BoardCardSummary, "cardId" | "createdAt">>(
  card: Pick<BoardCard, "id" | "completedAt">,
  summaries: ReadonlyArray<S> | null,
): S | null {
  if (card.completedAt === null || summaries === null) return null;
  const latest = summaries
    .filter((summary) => summary.cardId === card.id)
    .reduce<S | null>(
      (newest, summary) =>
        newest === null || Date.parse(summary.createdAt) > Date.parse(newest.createdAt)
          ? summary
          : newest,
      null,
    );
  if (latest === null) return null;
  return Date.parse(latest.createdAt) >= Date.parse(card.completedAt) ? latest : null;
}

/** Finished tasks whose summary left something open, in the order given. */
export function followUpsOf<T, S extends Pick<BoardCardSummary, "openItems">>(
  delivered: ReadonlyArray<{ readonly card: T; readonly summary: S | null }>,
): Array<{ readonly card: T; readonly openItems: string }> {
  return delivered.flatMap(({ card, summary }) => {
    const openItems = summary?.openItems.trim() ?? "";
    return openItems.length === 0 ? [] : [{ card, openItems }];
  });
}

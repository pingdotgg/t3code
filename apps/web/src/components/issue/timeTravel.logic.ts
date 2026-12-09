import type { IssueHistory } from "@t3tools/contracts";

import {
  calendarDay,
  daysBetween,
  endOfDay,
  samePath,
  startOfDay,
  valueAt,
} from "./boardHistory.logic";

/**
 * The days a sprint can be replayed on: its first day through today, or through its last day
 * once it has ended. None before it starts or without dates.
 */
export function scrubDays(
  sprint: { readonly startDate?: string | undefined; readonly finishDate?: string | undefined },
  now: number,
): ReadonlyArray<number> {
  const first = calendarDay(sprint.startDate);
  const last = calendarDay(sprint.finishDate);
  if (first === null) return [];
  const through = Math.min(last ?? Number.POSITIVE_INFINITY, startOfDay(now));
  return through < first ? [] : daysBetween(first, through);
}

/** What a replay reads and rewrites on a board row. */
export interface ReplayItem {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly boardColumn?: string | undefined;
  readonly state: { readonly name: string; readonly category: "open" | "closed" };
}

export interface Replay<T> {
  readonly rows: ReadonlyArray<T>;
  /** Shown as they are now, since their history was not read. */
  readonly unreplayed: number;
}

/**
 * The board's rows as they stood at `at`: each card in the board column and state it had then,
 * last changed when it last changed by then. A card created later, or in another sprint then
 * (when `sprintPath` names the sprint shown), is left out. A card without history stays as it is.
 */
export function replayRows<T extends ReplayItem>(
  rows: ReadonlyArray<T>,
  historyOf: (row: T) => IssueHistory | undefined,
  at: number,
  sprintPath: string | null,
): Replay<T> {
  let unreplayed = 0;
  const replayed = rows.flatMap((row): T[] => {
    const created = Date.parse(row.createdAt);
    if (!Number.isNaN(created) && created > at) return [];
    const history = historyOf(row);
    if (history === undefined) {
      unreplayed += 1;
      return [row];
    }
    if (
      sprintPath !== null &&
      !samePath(valueAt(history, "iteration", at, sprintPath), sprintPath)
    ) {
      return [];
    }
    const column = valueAt(history, "boardColumn", at, row.boardColumn ?? null);
    const stateName = valueAt(history, "state", at, row.state.name) ?? row.state.name;
    let changed = Number.isNaN(created) ? null : created;
    for (const transition of history.transitions) {
      const time = Date.parse(transition.at);
      if (!Number.isNaN(time) && time <= at && (changed === null || time > changed)) changed = time;
    }
    const { boardColumn: _column, ...rest } = row;
    return [
      {
        ...rest,
        ...(column === null ? {} : { boardColumn: column }),
        state: {
          ...row.state,
          name: stateName,
          // The category of a state it has left is not known here; the board's types decide it.
          category: stateName === row.state.name ? row.state.category : "open",
        },
        updatedAt: changed === null ? row.updatedAt : new Date(changed).toISOString(),
      } as T,
    ];
  });
  return { rows: replayed, unreplayed };
}

/** The moment a scrubbed day is shown at: its end, or now while it is today. */
export function replayMoment(day: number, now: number): number {
  return Math.min(endOfDay(day), now);
}

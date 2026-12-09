import type { IssueHistory } from "@t3tools/contracts";

import { DAY_MS, enteredAt } from "./boardHistory.logic";
import type { BoardColumnKind } from "./issueBoard.logic";

/** What the flow strip reads off a card. */
export interface FlowItem {
  readonly createdAt: string;
  readonly boardColumn?: string | undefined;
}

/**
 * How long a card has sat in the column it is in at `now`, in days: since its board column last
 * changed, or its state for a card that has no board column (such as a Task placed by state),
 * else since it was created. Null when its history was not read.
 */
export function columnAgeDays(
  item: FlowItem,
  history: IssueHistory | undefined,
  now: number,
): number | null {
  if (history === undefined) return null;
  const field = item.boardColumn === undefined ? "state" : "boardColumn";
  const since = enteredAt(history, field, now) ?? Date.parse(item.createdAt);
  if (Number.isNaN(since)) return null;
  return Math.max(0, (now - since) / DAY_MS);
}

export interface ColumnFlow {
  /** Cards whose age is known. */
  readonly measured: number;
  readonly averageDays: number | null;
  readonly oldestDays: number | null;
  /** Total days the column's cards have sat there: average age times count. */
  readonly load: number;
  readonly bottleneck: boolean;
}

/**
 * Each column's flow. The bottleneck is the in-progress column with the most load, the sum of its
 * cards' ages (average age × count), holding at least two measured cards. Columns new work waits
 * in and finished work leaves through are never one: they fill up by design.
 */
export function columnFlows<T>(
  columns: ReadonlyArray<{ readonly kind: BoardColumnKind; readonly items: ReadonlyArray<T> }>,
  ageOf: (item: T) => number | null,
): ReadonlyArray<ColumnFlow> {
  const flows = columns.map((column) => {
    const ages = column.items.flatMap((item) => {
      const age = ageOf(item);
      return age === null ? [] : [age];
    });
    const load = ages.reduce((total, age) => total + age, 0);
    return {
      kind: column.kind,
      measured: ages.length,
      averageDays: ages.length === 0 ? null : load / ages.length,
      oldestDays: ages.length === 0 ? null : Math.max(...ages),
      load,
    };
  });
  let bottleneck = -1;
  flows.forEach((flow, index) => {
    if (flow.kind !== "in-progress" || flow.measured < 2 || flow.load <= 0) return;
    if (bottleneck === -1 || flow.load > flows[bottleneck]!.load) bottleneck = index;
  });
  return flows.map(({ kind: _kind, ...flow }, index) => ({
    ...flow,
    bottleneck: index === bottleneck,
  }));
}

/** "2.1" for an average: one decimal under 10 days, whole days above. */
export function formatAverageDays(days: number): string {
  return days < 10 ? (Math.round(days * 10) / 10).toFixed(1) : String(Math.round(days));
}

/** Whole days, rounded down, for the oldest card. */
export function formatOldestDays(days: number): string {
  return String(Math.floor(days));
}

/** Oldest first; a card of unknown age goes last, keeping the order it had. */
export function byAgeOldestFirst<T>(ageOf: (item: T) => number | null) {
  return (left: T, right: T): number => {
    const a = ageOf(left);
    const b = ageOf(right);
    if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
    return b - a;
  };
}

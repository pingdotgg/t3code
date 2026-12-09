import type {
  AzureDevOpsTeamIteration,
  IssueHistory,
  IssueWorkflowCategory,
} from "@t3tools/contracts";

import {
  calendarDay,
  daysBetween,
  endOfDay,
  isWorkingDay,
  nextDay,
  samePath,
  sizeOf,
  startOfDay,
  valueAt,
  workingDaysBetween,
} from "./boardHistory.logic";

/** What sprint health reads off a board item. */
export interface HealthItem {
  readonly key: string;
  readonly createdAt: string;
  readonly priority?: number | undefined;
  readonly workItemType?: string | undefined;
  readonly state: { readonly name: string };
}

/** The workflow category of a state name for an item's type, as the board's types say. */
export type CategoryOf = (
  item: { readonly workItemType?: string | undefined },
  stateName: string,
) => IssueWorkflowCategory;

export interface BurndownDay {
  readonly day: number;
  readonly remaining: number;
  readonly remainingPoints: number;
}

export interface SprintHealth<T> {
  /** Before the sprint starts, during it, or after its last day. */
  readonly phase: "upcoming" | "active" | "ended";
  /** One per day from the first through today, or the last day once it has ended. */
  readonly burndown: ReadonlyArray<BurndownDay>;
  /** Calendar days the whole sprint spans, first and last included. */
  readonly sprintDays: number;
  /** Whether any item has story points or effort, so a points burndown means something. */
  readonly hasPoints: boolean;
  readonly scopeAdded: { readonly count: number; readonly points: number };
  readonly carriedOver: { readonly count: number; readonly points: number };
  /** Working days from today through the last day; every working day before it starts. */
  readonly daysLeft: number;
  /** Priority 1–2 items not yet started, once 3 or fewer working days are left. */
  readonly atRisk: ReadonlyArray<T>;
}

/** At risk once this many working days or fewer are left. */
export const AT_RISK_DAYS = 3;

const DONE: ReadonlySet<IssueWorkflowCategory> = new Set(["completed", "removed"]);

/**
 * The health of a sprint's items. An item counts toward a day when it existed by that day's end,
 * sat in this sprint then (always, when its history names no sprint), and was not finished.
 * Scope added is an item that came into the sprint after its first day; carry-over, one moved
 * here from the previous sprint. Sizes are each item's current story points or effort.
 */
export function sprintHealth<T extends HealthItem>(input: {
  readonly items: ReadonlyArray<T>;
  readonly historyOf: (item: T) => IssueHistory | undefined;
  readonly sprint: AzureDevOpsTeamIteration;
  readonly previous: AzureDevOpsTeamIteration | null;
  readonly categoryOf: CategoryOf;
  readonly now: number;
}): SprintHealth<T> | null {
  const first = calendarDay(input.sprint.startDate);
  const last = calendarDay(input.sprint.finishDate);
  if (first === null || last === null || last < first) return null;
  const today = startOfDay(input.now);
  const phase = today < first ? "upcoming" : today > last ? "ended" : "active";
  const shownLast = Math.min(last, today);

  const inSprintAt = (item: T, at: number) => {
    const created = Date.parse(item.createdAt);
    if (!Number.isNaN(created) && created > at) return false;
    const history = input.historyOf(item);
    const iteration = valueAt(history, "iteration", at, input.sprint.path);
    return samePath(iteration, input.sprint.path);
  };
  const openAt = (item: T, at: number) => {
    const state = valueAt(input.historyOf(item), "state", at, item.state.name);
    return state === null || !DONE.has(input.categoryOf(item, state));
  };
  const size = (item: T) => sizeOf(input.historyOf(item)) ?? 0;

  const burndown =
    phase === "upcoming"
      ? []
      : daysBetween(first, shownLast).map((day): BurndownDay => {
          // Today counts as of now, not as of a midnight still to come.
          const at = Math.min(endOfDay(day), input.now);
          const open = input.items.filter((item) => inSprintAt(item, at) && openAt(item, at));
          return {
            day,
            remaining: open.length,
            remainingPoints: open.reduce((total, item) => total + size(item), 0),
          };
        });

  const scopeAdded = { count: 0, points: 0 };
  const carriedOver = { count: 0, points: 0 };
  const afterFirstDay = nextDay(first);
  for (const item of input.items) {
    const history = input.historyOf(item);
    if (history === undefined) continue;
    let joined: number | null = null;
    let carried = false;
    for (const transition of history.transitions) {
      if (transition.field !== "iteration" || !samePath(transition.to, input.sprint.path)) continue;
      const at = Date.parse(transition.at);
      if (Number.isNaN(at)) continue;
      joined = at;
      if (input.previous !== null && samePath(transition.from, input.previous.path)) carried = true;
    }
    if (carried) {
      carriedOver.count += 1;
      carriedOver.points += size(item);
    } else if (joined !== null && joined >= afterFirstDay) {
      scopeAdded.count += 1;
      scopeAdded.points += size(item);
    }
  }

  // Today counts while it is a working day, even half over.
  const daysLeft = phase === "ended" ? 0 : workingDaysBetween(Math.max(first, today), last);

  const atRisk =
    phase === "active" && daysLeft <= AT_RISK_DAYS
      ? input.items
          .filter(
            (item) =>
              item.priority !== undefined &&
              item.priority >= 1 &&
              item.priority <= 2 &&
              input.categoryOf(item, item.state.name) === "proposed",
          )
          .toSorted((left, right) => (left.priority ?? 0) - (right.priority ?? 0))
      : [];

  return {
    phase,
    burndown,
    sprintDays: daysBetween(first, last).length,
    hasPoints: input.items.some((item) => sizeOf(input.historyOf(item)) !== null),
    scopeAdded,
    carriedOver,
    daysLeft,
    atRisk,
  };
}

/** An even line from the first day's remaining work to none on the last, for the sparkline. */
export function idealRemaining(start: number, dayIndex: number, totalDays: number): number {
  if (totalDays <= 1) return 0;
  return Math.max(0, start - (start * dayIndex) / (totalDays - 1));
}

export type SprintDayState = "past" | "today" | "future";

export interface SprintDayProgress {
  /** Before the first working day, from it through the last day, or after the last day. */
  readonly phase: "upcoming" | "active" | "ended";
  /** Working days from the first through today; on a weekend, through the Friday before. */
  readonly day: number;
  /** One per working day of the sprint (its local midnight), weekends left out. */
  readonly days: ReadonlyArray<{ readonly at: number; readonly state: SprintDayState }>;
  /** The first working day and the last day, local midnights. */
  readonly startsOn: number;
  readonly endsOn: number;
}

/** Where today falls among a sprint's working days, for its "Day d/N" bar. */
export function sprintDayProgress(
  sprint: { readonly startDate?: string | undefined; readonly finishDate?: string | undefined },
  now: number,
): SprintDayProgress | null {
  const first = calendarDay(sprint.startDate);
  const last = calendarDay(sprint.finishDate);
  if (first === null || last === null || last < first) return null;
  const workingDays = daysBetween(first, last).filter(isWorkingDay);
  const startsOn = workingDays[0];
  if (startsOn === undefined) return null;
  const today = startOfDay(now);
  const days = workingDays.map((at): SprintDayProgress["days"][number] => ({
    at,
    state: at < today ? "past" : at === today ? "today" : "future",
  }));
  return {
    phase: today < startsOn ? "upcoming" : today > last ? "ended" : "active",
    day: days.filter((entry) => entry.state !== "future").length,
    days,
    startsOn,
    endsOn: last,
  };
}

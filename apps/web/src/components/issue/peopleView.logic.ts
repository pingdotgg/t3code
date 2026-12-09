import type { IssueWorkflowCategory } from "@t3tools/contracts";

import {
  idleDays,
  isViewer,
  personDisplayName,
  personInitials,
  sortBoardItems,
  UNASSIGNED_PERSON,
  type BoardItem,
} from "./issueBoard.logic";

/** What the people view reads off a listed work item. */
export interface PeopleItem extends BoardItem {
  readonly assignees: ReadonlyArray<{ readonly login: string; readonly name: string | null }>;
}

export type PeopleStage = "notStarted" | "inProgress" | "done";

export const PEOPLE_STAGES: ReadonlyArray<PeopleStage> = ["notStarted", "inProgress", "done"];

/** Proposed work is not started, finished work done, removed work left out, the rest doing. */
export function stageOf(category: IssueWorkflowCategory): PeopleStage | null {
  if (category === "removed") return null;
  if (category === "proposed") return "notStarted";
  if (category === "completed") return "done";
  return "inProgress";
}

/** Columns or states where the work waits on someone else: a reviewer or a tester. */
const WAITING = /\b(code review|ready for test(ing)?)\b/iu;

export const isWaiting = (item: BoardItem) =>
  WAITING.test(item.boardColumn ?? "") || WAITING.test(item.state.name);

/** Above this times the team median of open items is Heavy; at or below `LIGHT_RATIO`, Light. */
export const HEAVY_RATIO = 1.5;
export const LIGHT_RATIO = 0.5;
/** Fewer assigned people than this have no meaningful median. */
export const MIN_PEOPLE_FOR_MEDIAN = 3;

export type PersonWeight = "heavy" | "light" | null;

export interface PersonSignals<T> {
  /** In progress, untouched `IDLE_DAYS` or more. */
  readonly idle: ReadonlyArray<T>;
  /** Priority 1–2, not started. */
  readonly urgentNotStarted: ReadonlyArray<T>;
  /** In Code Review or Ready for Testing. */
  readonly waiting: ReadonlyArray<T>;
}

export interface StageLoad {
  readonly notStarted: number;
  readonly inProgress: number;
  readonly done: number;
  readonly count: number;
  /** Summed story points or effort of the items that have them; null when none do. */
  readonly points: number | null;
}

export interface PersonLoad<T> extends StageLoad {
  /** The lowercased login, or `UNASSIGNED_PERSON`. */
  readonly key: string;
  readonly login: string | null;
  readonly name: string;
  readonly initials: string;
  readonly me: boolean;
  /** Each stage's items, highest priority first. */
  readonly stages: Readonly<Record<PeopleStage, ReadonlyArray<T>>>;
  /** Items not done, which is what Heavy and Light compare. */
  readonly open: number;
  readonly weight: PersonWeight;
  readonly signals: PersonSignals<T>;
}

export interface PeopleLoad<T> {
  readonly people: ReadonlyArray<PersonLoad<T>>;
  /** Every item once, however many people it is assigned to. */
  readonly team: StageLoad;
  /** The median of open items per assigned person; null when there are too few people. */
  readonly median: number | null;
}

export function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Heavy well above the median, Light well below it; nothing near it or without one. */
export function weightOf(open: number, teamMedian: number | null): PersonWeight {
  if (teamMedian === null || teamMedian <= 0) return null;
  if (open > teamMedian * HEAVY_RATIO) return "heavy";
  if (open <= teamMedian * LIGHT_RATIO) return "light";
  return null;
}

function stageLoad<T extends PeopleItem>(
  staged: ReadonlyArray<{ item: T; stage: PeopleStage }>,
  sizeOf: (item: T) => number | null,
): StageLoad {
  const sizes = staged.map(({ item }) => sizeOf(item)).filter((size) => size !== null);
  const count = (stage: PeopleStage) => staged.filter((entry) => entry.stage === stage).length;
  return {
    notStarted: count("notStarted"),
    inProgress: count("inProgress"),
    done: count("done"),
    count: staged.length,
    points: sizes.length === 0 ? null : sizes.reduce((total, size) => total + size, 0),
  };
}

function signalsOf<T extends PeopleItem>(
  stages: Record<PeopleStage, ReadonlyArray<T>>,
  now: number,
): PersonSignals<T> {
  return {
    idle: stages.inProgress.filter((item) => idleDays(item.updatedAt, now) !== null),
    urgentNotStarted: stages.notStarted.filter(
      (item) => item.priority !== undefined && item.priority >= 1 && item.priority <= 2,
    ),
    waiting: stages.inProgress.filter(isWaiting),
  };
}

/**
 * Each assignee's sprint load: their items by stage, counts and points, signals, and Heavy or
 * Light against the team median of open items. An item with two assignees is in both rows and
 * counted once in the team totals. Removed items are left out.
 */
export function peopleLoad<T extends PeopleItem>(input: {
  readonly items: ReadonlyArray<T>;
  readonly categoryOf: (item: T) => IssueWorkflowCategory;
  readonly sizeOf: (item: T) => number | null;
  readonly viewer: string | null | undefined;
  readonly now: number;
}): PeopleLoad<T> {
  const staged = input.items.flatMap((item) => {
    const stage = stageOf(input.categoryOf(item));
    return stage === null ? [] : [{ item, stage }];
  });
  const byPerson = new Map<
    string,
    { login: string | null; name: string; entries: Array<{ item: T; stage: PeopleStage }> }
  >();
  for (const entry of staged) {
    const actors = entry.item.assignees.length === 0 ? [null] : entry.item.assignees;
    for (const actor of actors) {
      const key = actor === null ? UNASSIGNED_PERSON : actor.login.trim().toLowerCase();
      let person = byPerson.get(key);
      if (person === undefined) {
        person = {
          login: actor?.login ?? null,
          name: actor === null ? "" : personDisplayName(actor.name, actor.login),
          entries: [],
        };
        byPerson.set(key, person);
      }
      person.entries.push(entry);
    }
  }
  const rows = [...byPerson.entries()].map(([key, person]) => {
    const load = stageLoad(person.entries, input.sizeOf);
    const stages = Object.fromEntries(
      PEOPLE_STAGES.map((stage) => [
        stage,
        sortBoardItems(
          person.entries.filter((entry) => entry.stage === stage).map((entry) => entry.item),
          "priority",
        ),
      ]),
    ) as Record<PeopleStage, ReadonlyArray<T>>;
    return {
      ...load,
      key,
      login: person.login,
      name: person.name,
      initials: person.login === null ? "" : personInitials(person.name, person.login),
      me: person.login !== null && isViewer(person.login, input.viewer),
      stages,
      open: load.count - load.done,
      signals: signalsOf(stages, input.now),
    };
  });
  const assigned = rows.filter((row) => row.login !== null);
  const teamMedian =
    assigned.length < MIN_PEOPLE_FOR_MEDIAN ? null : median(assigned.map((row) => row.open));
  return {
    people: rows.map((row) => ({
      ...row,
      weight: row.login === null ? null : weightOf(row.open, teamMedian),
    })),
    team: stageLoad(staged, input.sizeOf),
    median: teamMedian,
  };
}

export type PeopleSort = "load" | "name";

/**
 * The viewer first and the unassigned last; between them most open items first (then most items,
 * then by name), or by name.
 */
export function sortPeople<T>(
  people: ReadonlyArray<PersonLoad<T>>,
  sort: PeopleSort,
): ReadonlyArray<PersonLoad<T>> {
  return people.toSorted((left, right) => {
    if (left.login === null || right.login === null) {
      return left.login === right.login ? 0 : left.login === null ? 1 : -1;
    }
    if (left.me !== right.me) return left.me ? -1 : 1;
    const byName = left.name.localeCompare(right.name);
    if (sort === "name") return byName;
    return right.open - left.open || right.count - left.count || byName;
  });
}

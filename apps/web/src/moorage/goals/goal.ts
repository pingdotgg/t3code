/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { isOpenWork, type GoalMeasure } from "@t3tools/client-runtime/moorage-sample-work";

import type { Goal, ProductEntry, ProjectEntry, WorkScope } from "../products/data";
import { workOf, type WorkRowView } from "../products/model";
import { itemName, listed, timeAgo } from "../panel/workItem";

export type NumberMeasure = Extract<GoalMeasure, { kind: "number" }>;

export interface GoalView {
  readonly goal: Goal;
  readonly product: ProductEntry;
}

const MONTH = 30 * 24;

/** The Goals a scope shows: those of its Product, or of every Product under All. */
export const goalsOf = (
  products: ReadonlyArray<ProductEntry>,
  scope: WorkScope,
): ReadonlyArray<GoalView> =>
  (scope.product ? [scope.product] : products).flatMap((product) =>
    product.goals.map((goal) => ({ goal, product })),
  );

/** A Goal as an address names it. Two Products can use the same key. */
export const goalAddress = ({ goal, product }: GoalView) => `${product.slug}:${goal.key}`;

/** The Goal an item points to. */
export function goalOfItem(
  products: ReadonlyArray<ProductEntry>,
  row: WorkRowView,
): GoalView | undefined {
  const product = products.find((entry) =>
    entry.projects.some((project) => project.slug === row.project.slug),
  );
  const goal = product?.goals.find((entry) => entry.key === row.record.goal);
  return product && goal && { goal, product };
}

export const amount = (measure: NumberMeasure, value: number) => `${value}${measure.unit}`;

export const targetOf = (measure: NumberMeasure) =>
  `${measure.good} ${amount(measure, measure.target)}`;

export const meets = (measure: NumberMeasure, value: number) =>
  measure.good === "under" ? value < measure.target : value > measure.target;

const latest = (measure: NumberMeasure) => measure.readings[measure.readings.length - 1]!;

export const GOAL_STATUS = {
  "on-track": "On track",
  slipping: "Slipping",
  "off-track": "Off track",
  "not-measured": "Not measured yet",
} as const;
export type GoalStatus = keyof typeof GOAL_STATUS;

/**
 * Always worked out, never set. A Goal that misses its target is slipping while it still met it
 * within the last month, and off track after that.
 */
export function statusOf({ measure }: Goal): GoalStatus {
  switch (measure.kind) {
    case "missing":
      return "not-measured";
    case "by-hand":
      return measure.checks[0]!.good ? "on-track" : "off-track";
    case "number":
      if (meets(measure, latest(measure).value)) return "on-track";
      return measure.readings.some(
        (reading) => reading.hoursAgo <= MONTH && meets(measure, reading.value),
      )
        ? "slipping"
        : "off-track";
  }
}

/** "Now 1.4 s, target under 1 s". */
export const nowAndTarget = (measure: NumberMeasure) =>
  `Now ${amount(measure, latest(measure).value)}, target ${targetOf(measure)}`;

/** Which way it went since the reading closest to a month before the last one. */
export function sinceLastMonth(measure: NumberMeasure): string | null {
  const now = latest(measure);
  const distance = (hoursAgo: number) => Math.abs(hoursAgo - now.hoursAgo - MONTH);
  const then = measure.readings.reduce((best, reading) =>
    distance(reading.hoursAgo) < distance(best.hoursAgo) ? reading : best,
  );
  if (then === now) return null;
  if (then.value === now.value) return "The same as a month ago";
  const better = measure.good === "under" ? now.value < then.value : now.value > then.value;
  return `${better ? "Better" : "Worse"} than a month ago, when it was ${amount(measure, then.value)}`;
}

export const measuredWhen = (measure: NumberMeasure) =>
  `Measured ${timeAgo(latest(measure).hoursAgo)}, ${measure.source}`;

/** When finished work reached the main branch. */
const landedHoursAgo = ({ record, hoursAgo }: WorkRowView) =>
  (["merged", "on-dev", "released", "done"] as const)
    .map((kind) => record.events?.find((event) => event.kind === kind)?.hoursAgo)
    .find((hours) => hours !== undefined) ?? hoursAgo;

export interface FinishedWork {
  readonly row: WorkRowView;
  readonly landed: number;
  /** Ties the mark in the chart to the line in the list. */
  readonly number: number;
}

/** The work of these Projects that points to a Goal, open and finished. */
export function workTowards(goal: Goal, projects: ReadonlyArray<ProjectEntry>) {
  const rows = workOf(projects).allRows.filter((row) => row.record.goal === goal.key);
  const finished: ReadonlyArray<FinishedWork> = rows
    .filter((row) => !isOpenWork(row) && row.state !== "rejected")
    .map((row) => ({ row, landed: landedHoursAgo(row) }))
    .toSorted((left, right) => right.landed - left.landed)
    .map((entry, index) => ({ ...entry, number: index + 1 }));
  return { open: rows.filter(isOpenWork), finished: finished.toReversed() };
}

/** A Goal's work in the order it lists it, for the arrows of an opened item. */
export function goalRows({ goal, product }: GoalView, { project }: WorkScope) {
  const { open, finished } = workTowards(goal, project ? [project] : product.projects);
  return [...open, ...finished.map((work) => work.row)];
}

/** What was measured before and after work landed. It says nothing about the cause. */
export function changeAfter(measure: GoalMeasure, landed: number): string | null {
  if (measure.kind !== "number") return null;
  const before = measure.readings.findLast((reading) => reading.hoursAgo > landed);
  const after = measure.readings.find((reading) => reading.hoursAgo <= landed);
  if (!after) return "Not measured since";
  if (!before) return `${amount(measure, after.value)} after it`;
  return before.value === after.value
    ? `${amount(measure, after.value)} before and after`
    : `${amount(measure, before.value)} before, ${amount(measure, after.value)} after`;
}

export type GoalAction = "new-story" | "set-measure" | "check" | "bring-back";

/** What a Goal needs from the person now, or null when it needs nothing. */
export function goalNextStep(
  { goal, product }: GoalView,
  open: ReadonlyArray<WorkRowView>,
  scope: Pick<WorkScope, "project">,
): { readonly sentence: string; readonly action: GoalAction | null } | null {
  if (goal.retired) {
    const retired = goal.events.find((event) => event.kind === "retired");
    return {
      sentence: retired
        ? `Retired ${timeAgo(retired.hoursAgo)} by ${retired.by}${retired.words ? `: ${retired.words}` : ""}`
        : "Retired",
      action: "bring-back",
    };
  }
  if (goal.measure.kind === "missing")
    return { sentence: goal.measure.needs, action: "set-measure" };
  if (goal.measure.kind === "by-hand") {
    const check = goal.measure.checks[0]!;
    return {
      sentence: `Last checked ${timeAgo(check.hoursAgo)}: ${check.good ? "good" : "not good"}`,
      action: "check",
    };
  }
  if (statusOf(goal) === "on-track") return null;
  if (open.length === 0) {
    const elsewhere = product.projects
      .filter((project) => workTowards(goal, [project]).open.length > 0)
      .map((project) => project.name);
    return {
      sentence:
        elsewhere.length > 0 && scope.project
          ? `Nobody in ${scope.project.name} is working on this. ${listed(elsewhere)} ${elsewhere.length === 1 ? "is" : "are"}.`
          : "Nobody is working on this",
      action: "new-story",
    };
  }
  const building = open.filter((row) => row.state === "in_progress").map(itemName);
  return {
    sentence:
      building.length > 0
        ? `${listed(building)} ${building.length === 1 ? "is" : "are"} being built`
        : `${listed(open.map(itemName))} ${open.length === 1 ? "is" : "are"} open, and nothing is being built now`,
    action: null,
  };
}

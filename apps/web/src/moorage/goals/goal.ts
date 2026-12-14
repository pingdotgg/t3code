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

const written = (value: number) => value.toLocaleString("en", { maximumFractionDigits: 6 });

export const amount = (measure: NumberMeasure, value: number) => `${written(value)}${measure.unit}`;

/** A unit short enough to stand behind every number: "%", " s". */
export const hasShortUnit = ({ unit }: NumberMeasure) => unit.length <= 3;

export const targetOf = (measure: NumberMeasure) =>
  `${measure.good} ${amount(measure, measure.target)}`;

export interface TargetStep {
  /** When it began to count. */
  readonly hoursAgo: number;
  readonly value: number;
}

/** The targets that counted in the last `start` hours, oldest first. */
export function targetSteps({ events }: Goal, { target }: NumberMeasure, start: number) {
  const steps: TargetStep[] = [];
  let value = target;
  for (const event of events.toSorted((left, right) => left.hoursAgo - right.hoursAgo)) {
    if (!event.target || event.hoursAgo >= start) continue;
    steps.unshift({ hoursAgo: event.hoursAgo, value });
    const was = Number(/-?\d[\d,]*(\.\d+)?/.exec(event.target.was)?.[0].replaceAll(",", ""));
    // Without the number before it, the line starts at the change.
    if (Number.isNaN(was)) return steps;
    value = was;
  }
  return [{ hoursAgo: start, value }, ...steps];
}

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

/** Hours as an age that stays exact for the first two weeks. */
export function ago(hours: number) {
  return hours < 14 * 24 ? timeAgo(hours) : `${Math.round(hours / (7 * 24))} weeks ago`;
}

/** Which way it went since the reading closest to a month before the last one. */
export function sinceLastMonth(measure: NumberMeasure) {
  const now = latest(measure);
  const age = (reading: { readonly hoursAgo: number }) => reading.hoursAgo - now.hoursAgo;
  const then = measure.readings.reduce((best, reading) =>
    Math.abs(age(reading) - MONTH) < Math.abs(age(best) - MONTH) ? reading : best,
  );
  if (then === now) return null;
  const when = Math.abs(age(then) - MONTH) <= 5 * 24 ? "a month ago" : ago(age(then));
  if (then.value === now.value) return { way: "same", when, value: then.value } as const;
  const better = measure.good === "under" ? now.value < then.value : now.value > then.value;
  return { way: better ? "better" : "worse", when, value: then.value } as const;
}

/** How it goes and which way, such as "Off track" with ", but better than a month ago". */
export function headlineOf(goal: Goal) {
  const status = statusOf(goal);
  const since = goal.measure.kind === "number" ? sinceLastMonth(goal.measure) : null;
  if (!since) return { status, trend: "" };
  if (since.way === "same") return { status, trend: `, the same as ${since.when}` };
  const agrees = (status === "on-track") === (since.way === "better");
  return { status, trend: `, ${agrees ? "and" : "but"} ${since.way} than ${since.when}` };
}

export const measuredWhen = (measure: NumberMeasure) =>
  `Measured ${timeAgo(latest(measure).hoursAgo)}, ${measure.source}`;

export const dateOf = (hoursAgo: number) =>
  new Date(Date.now() - hoursAgo * 3_600_000).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

/** When finished work reached the main branch. */
const landedHoursAgo = ({ record, hoursAgo }: WorkRowView) =>
  (["merged", "on-dev", "released", "done"] as const)
    .map((kind) => record.events?.find((event) => event.kind === kind)?.hoursAgo)
    .find((hours) => hours !== undefined) ?? hoursAgo;

export interface FinishedWork {
  readonly row: WorkRowView;
  readonly landed: number;
  /** Ties the mark in the chart to the line in the list. Older work is not in the chart. */
  readonly number: number | null;
}

/** A line needs two readings. */
export const hasChart = (measure: GoalMeasure): measure is NumberMeasure =>
  measure.kind === "number" && measure.readings.length > 1;

/** The work of these Projects that points to a Goal, open and finished. */
export function workTowards(goal: Goal, projects: ReadonlyArray<ProjectEntry>) {
  const rows = workOf(projects).allRows.filter((row) => row.record.goal === goal.key);
  const finished = rows
    .filter((row) => !isOpenWork(row) && row.state !== "rejected")
    .map((row) => ({ row, landed: landedHoursAgo(row) }))
    .toSorted((left, right) => right.landed - left.landed);
  const start = hasChart(goal.measure) ? goal.measure.readings[0]!.hoursAgo : -1;
  const older = finished.filter((work) => work.landed > start).length;
  return {
    /** What is being built comes first. */
    open: rows
      .filter(isOpenWork)
      .toSorted(
        (left, right) =>
          Number(right.state === "in_progress") - Number(left.state === "in_progress"),
      ),
    finished: finished
      .map((work, index): FinishedWork => ({
        ...work,
        number: index < older ? null : index - older + 1,
      }))
      .toReversed(),
  };
}

/** A Goal's work in the order it lists it, for the arrows of an opened item. */
export function goalRows({ goal, product }: GoalView, { project }: WorkScope) {
  const { open, finished } = workTowards(goal, project ? [project] : product.projects);
  return [...open, ...finished.map((work) => work.row)];
}

/** What was measured before and after work landed. It says nothing about the cause. */
export function changeAfter(measure: NumberMeasure, landed: number): string {
  const before = measure.readings.findLast((reading) => reading.hoursAgo > landed);
  const after = measure.readings.find((reading) => reading.hoursAgo <= landed);
  // A row has little room, so a long number is shortened: 21.5K.
  const show = (value: number) =>
    Math.abs(value) >= 10_000
      ? value.toLocaleString("en", { notation: "compact", maximumFractionDigits: 1 })
      : hasShortUnit(measure)
        ? amount(measure, value)
        : written(value);
  if (!after) return "Not measured since";
  if (!before) return `${show(after.value)} after`;
  return before.value === after.value
    ? `${show(after.value)} before and after`
    : `${show(before.value)} before, ${show(after.value)} after`;
}

/** Who is building an item, where somebody is. */
export const builderOf = ({ state, record }: WorkRowView) =>
  state === "in_progress"
    ? record.events?.find((event) => event.kind === "started")?.by
    : undefined;

/** What the Goal's other Projects do for it: only an item being built is being worked on. */
export function elsewhere({ goal, product }: GoalView, { project }: Pick<WorkScope, "project">) {
  if (!project) return [];
  return product.projects
    .filter((entry) => entry.slug !== project.slug)
    .flatMap((entry) => {
      const { open } = workTowards(goal, [entry]);
      const building = open.filter((row) => row.state === "in_progress");
      if (building.length > 0)
        return [`${entry.name} is working on ${listed(building.map(itemName))}.`];
      const ready = open.filter((row) => row.state === "accepted");
      if (ready.length > 0) return [`${entry.name} has ${listed(ready.map(itemName))} ready.`];
      return open.length > 0 ? [`${entry.name} has ${listed(open.map(itemName))} proposed.`] : [];
    });
}

export type GoalAction = "new-story" | "set-measure" | "check";

/** What a Goal needs from the person now, or null when it needs nothing. */
export function goalNeeds(
  entry: GoalView,
  open: ReadonlyArray<WorkRowView>,
  scope: Pick<WorkScope, "project">,
): { readonly sentence: string; readonly action: GoalAction } | null {
  const { goal } = entry;
  if (goal.retired) return null;
  const { measure } = goal;
  if (measure.kind === "missing") return { sentence: measure.needs, action: "set-measure" };
  if (measure.kind === "by-hand" && measure.checks[0]!.hoursAgo > MONTH)
    return { sentence: "Nobody has checked this for a month", action: "check" };
  if (statusOf(goal) !== "on-track" && open.length === 0 && elsewhere(entry, scope).length === 0)
    return { sentence: "Nobody is working on this", action: "new-story" };
  return null;
}

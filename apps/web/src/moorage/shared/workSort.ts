import type { WorkRowView } from "../products/model";
import { itemStatus, type StatusKey } from "./look";

export type WorkSortKey =
  | "number"
  | "title"
  | "project"
  | "state"
  | "area"
  | "priority"
  | "size"
  | "updated";

export interface WorkSort {
  readonly key: WorkSortKey;
  /** The other way round from the column's first click. */
  readonly reversed: boolean;
}

/** The lists' own order: the latest change first. */
export const DEFAULT_WORK_SORT: WorkSort = { key: "updated", reversed: false };

const STATUS_ORDER: ReadonlyArray<StatusKey> = [
  "needs-you",
  "in-progress",
  "ready",
  "not-started",
  "merged",
  "done",
  "rejected",
];
const SIZE_ORDER = ["s", "m", "l", "xl"] as const;

const text = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "base", numeric: true });

/** Each column in the order of its first click: Urgent, the newest change, smallest, A to Z. */
const COMPARE: Record<WorkSortKey, (left: WorkRowView, right: WorkRowView) => number> = {
  number: (left, right) => left.number - right.number,
  title: (left, right) => text(left.title, right.title),
  project: (left, right) => text(left.project.name, right.project.name),
  state: (left, right) =>
    STATUS_ORDER.indexOf(itemStatus(left).key) - STATUS_ORDER.indexOf(itemStatus(right).key),
  area: (left, right) => text(left.area, right.area),
  priority: (left, right) => text(left.priority, right.priority),
  size: (left, right) =>
    SIZE_ORDER.indexOf(left.size ?? "s") - SIZE_ORDER.indexOf(right.size ?? "s"),
  updated: (left, right) => left.hoursAgo - right.hoursAgo,
};

/** A blank area or size stays below the rest whichever way the column runs. */
const blank = (row: WorkRowView, key: WorkSortKey) =>
  (key === "area" && row.area.trim() === "") || (key === "size" && row.size === null);

/** Rows in this order. Equal rows keep the order they came in, the latest change first. */
export function sortWork(
  rows: ReadonlyArray<WorkRowView>,
  { key, reversed }: WorkSort,
): ReadonlyArray<WorkRowView> {
  return rows.toSorted(
    (left, right) =>
      Number(blank(left, key)) - Number(blank(right, key)) ||
      (reversed ? -1 : 1) * COMPARE[key](left, right),
  );
}

/** A click on a column: the same one turns round, another starts at its first order. */
export const nextWorkSort = (current: WorkSort, key: WorkSortKey): WorkSort => ({
  key,
  reversed: current.key === key ? !current.reversed : false,
});

/** As the address writes it: `priority`, or `-priority` turned round. The default is absent. */
export function writeWorkSort(sort: WorkSort): string | undefined {
  if (sort.key === DEFAULT_WORK_SORT.key && !sort.reversed) return undefined;
  return `${sort.reversed ? "-" : ""}${sort.key}`;
}

export function readWorkSort(raw: unknown): WorkSort {
  if (typeof raw !== "string") return DEFAULT_WORK_SORT;
  const reversed = raw.startsWith("-");
  const key = reversed ? raw.slice(1) : raw;
  return Object.hasOwn(COMPARE, key) ? { key: key as WorkSortKey, reversed } : DEFAULT_WORK_SORT;
}

/** Whether the rows run from high to low: a first click on Priority or Updated does. */
export const workSortDescending = ({ key, reversed }: WorkSort) =>
  (key === "priority" || key === "updated") !== reversed;

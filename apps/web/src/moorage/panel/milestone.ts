/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { Milestone } from "@t3tools/client-runtime/moorage-sample-work";

import { workOf, type MilestoneView, type WorkRowView } from "../products/model";
import { isPlanning } from "./workItem";
import { DEFAULT_WORK_SORT, sortWork, type WorkSort } from "../shared/workSort";

/** Moorage's states, in the order a Milestone shows them. */
export const MILESTONE_GROUPS = [
  { key: "in_progress", label: "Building" },
  { key: "accepted", label: "Ready" },
  { key: "proposed", label: "Proposed" },
  { key: "landed", label: "Merged" },
  { key: "on_dev", label: "On dev" },
  { key: "released", label: "Released" },
  { key: "done", label: "Done" },
  { key: "rejected", label: "Rejected" },
] as const satisfies ReadonlyArray<{ key: WorkRowView["state"]; label: string }>;

/** A Milestone's items in the order it shows them, sorted within each state, or only those of one state. */
export function milestoneRows(
  allRows: ReadonlyArray<WorkRowView>,
  milestone: Milestone,
  state: WorkRowView["state"] | null,
  sort: WorkSort = DEFAULT_WORK_SORT,
) {
  const members = allRows.filter((row) => milestone.numbers.includes(row.number));
  return MILESTONE_GROUPS.filter(({ key }) => state === null || state === key).flatMap(({ key }) =>
    sortWork(
      members.filter((row) => row.state === key),
      sort,
    ),
  );
}

/** How far a Milestone is, and what a run of it would do. */
export function milestoneWork(milestone: MilestoneView) {
  const { allRows } = workOf([milestone.project]);
  const rows = milestoneRows(allRows, milestone, null);
  const of = (state: WorkRowView["state"]) => rows.filter((row) => row.state === state);
  return {
    rows,
    // Only Done counts, and a rejected item is nothing to finish.
    done: of("done").length,
    total: rows.length - of("rejected").length,
    building: of("in_progress"),
    toAccept: of("proposed"),
    // An Epic or Feature is built through the items under it, so it is never started itself.
    toStart: of("accepted").filter((row) => !isPlanning(row)),
  };
}

/** Who builds an item, and in which thread. Events are newest first. */
export const buildOf = (row: WorkRowView) =>
  row.record.events?.find((event) => event.kind === "started");

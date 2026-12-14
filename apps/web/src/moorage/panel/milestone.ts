/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { Milestone } from "@t3tools/client-runtime/moorage-sample-work";

import { workOf, type MilestoneView, type WorkRowView } from "../products/model";
import { itemStatus, type StatusKey } from "../shared/look";
import { itemName, listed } from "./workItem";

/** A Milestone's groups in the order it shows them. Finished ones are folded. */
export const MILESTONE_GROUPS = [
  { key: "needs-you", label: "Needs your yes", folded: false },
  { key: "in-progress", label: "In progress", folded: false },
  { key: "ready", label: "Ready", folded: false },
  { key: "merged", label: "Merged, waiting for a release", folded: false },
  { key: "done", label: "Done", folded: true },
  { key: "rejected", label: "Rejected", folded: true },
] as const satisfies ReadonlyArray<{ key: StatusKey; label: string; folded: boolean }>;

/** A Milestone's items in the order it shows them, or only those of one group. */
export function milestoneRows(
  allRows: ReadonlyArray<WorkRowView>,
  milestone: Milestone,
  group: StatusKey | null,
) {
  const members = allRows.filter((row) => milestone.numbers.includes(row.number));
  return MILESTONE_GROUPS.filter((entry) => group === null || group === entry.key).flatMap(
    (entry) => members.filter((row) => itemStatus(row).key === entry.key),
  );
}

/** How far a Milestone is, and what a run of it would do. */
export function milestoneWork(milestone: MilestoneView) {
  const { allRows } = workOf([milestone.project]);
  const rows = milestoneRows(allRows, milestone, null);
  const of = (key: StatusKey) => rows.filter((row) => itemStatus(row).key === key);
  const done = of("done").length;
  const total = rows.length - of("rejected").length;
  return {
    rows,
    done,
    total,
    left: total - done,
    merged: of("merged").length,
    needsYou: of("needs-you"),
    building: of("in-progress"),
    toAccept: rows.filter((row) => row.state === "proposed"),
    // A Feature is built through its Stories, so it is never started itself.
    toStart: of("ready").filter((row) => row.kind !== "feature"),
  };
}
export type MilestoneWork = ReturnType<typeof milestoneWork>;

const STATUS_WORD = {
  "needs-you": "Needs your yes",
  "in-progress": "In progress",
  ready: "Ready to run",
  merged: "Waiting for a release",
  done: "Finished",
  "not-started": "Not started",
} as const;

export function milestoneStatus(work: MilestoneWork) {
  const key =
    work.needsYou.length > 0
      ? "needs-you"
      : work.building.length > 0
        ? "in-progress"
        : work.rows.length > 0 && work.left === 0
          ? "done"
          : work.toStart.length > 0
            ? "ready"
            : work.merged > 0
              ? "merged"
              : "not-started";
  return { key, label: STATUS_WORD[key] } as const;
}

/** Who builds an item, and in which thread. Events are newest first. */
export const buildOf = (row: WorkRowView) =>
  row.record.events?.find((event) => event.kind === "started");

/** "Claude is building Story 14 and Codex is building Bug 24". */
export function buildingSentence({ building, rows, left, total }: MilestoneWork) {
  if (rows.length === 0) return "It has no items yet";
  if (total === 0) return "All its items were rejected";
  if (building.length === 0)
    return left === 0 ? "Everything is finished" : "Nothing is being built now";
  const agents = [...new Set(building.map((row) => buildOf(row)?.by))];
  if (building.length > 3) {
    const known = agents.filter((agent) => agent !== undefined);
    return `${building.length} items are being built${known.length > 0 ? ` by ${listed(known)}` : ""}`;
  }
  return listed(
    agents.map((agent) => {
      const names = building.filter((row) => buildOf(row)?.by === agent).map(itemName);
      if (agent) return `${agent} is building ${listed(names)}`;
      return `${listed(names)} ${names.length === 1 ? "is" : "are"} being built`;
    }),
  );
}

/** What the Milestone waits for, above all from the person. */
export function waitingSentence(work: MilestoneWork) {
  const { needsYou, toAccept, toStart, merged, building, left } = work;
  const toConfirm = needsYou.length - toAccept.length;
  const ready = `${toStart.length} ${toStart.length === 1 ? "item is" : "items are"} ready to start`;
  if (needsYou.length > 0) {
    const asks = [
      ...(toAccept.length > 0 ? [`${toAccept.length} to accept`] : []),
      ...(toConfirm > 0 ? [`${toConfirm} to mark Done`] : []),
    ];
    // With nothing to accept, this is what the Run button beside it is for.
    const alsoReady = toAccept.length === 0 && toStart.length > 0 ? `. ${ready}` : "";
    return `Needs your yes: ${asks.join(", ")}${alsoReady}`;
  }
  if (toStart.length > 0) return ready;
  if (left === 0) return null;
  if (building.length === 0 && merged > 0)
    return `${merged} ${merged === 1 ? "item waits" : "items wait"} for a release`;
  return "Nothing for you to do";
}

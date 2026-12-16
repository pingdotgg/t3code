/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  BlocksIcon,
  BookOpenIcon,
  BugIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePlayIcon,
  CircleQuestionMarkIcon,
  CircleSlashIcon,
  ContrastIcon,
  FlagIcon,
  LayersIcon,
  SquareCheckIcon,
  TargetIcon,
  type LucideIcon,
} from "lucide-react";

import { nextStep } from "../panel/workItem";
import type { MoorageWorkState } from "@t3tools/contracts";
import type { WorkRowView } from "../products/model";

/** One icon per kind of thing, the same on every Moorage page. */
export const KIND_ICON = {
  story: BookOpenIcon,
  bug: BugIcon,
  feature: BlocksIcon,
  epic: LayersIcon,
  task: SquareCheckIcon,
  milestone: FlagIcon,
  goal: TargetIcon,
} as const satisfies Record<string, LucideIcon>;

export type StatusKey =
  | "needs-you"
  | "ready"
  | "in-progress"
  | "merged"
  | "done"
  | "rejected"
  | "not-started";

/** One colour and one icon per status. A word always stands beside the colour. */
export const STATUS_LOOK = {
  "needs-you": {
    badge: "decision",
    text: "text-decision-foreground",
    icon: CircleQuestionMarkIcon,
  },
  ready: { badge: "info", text: "text-info-foreground", icon: CirclePlayIcon },
  "in-progress": { badge: "warning", text: "text-warning-foreground", icon: ContrastIcon },
  merged: { badge: "secondary", text: "text-muted-foreground", icon: CircleDashedIcon },
  done: { badge: "success", text: "text-success-foreground", icon: CircleCheckIcon },
  rejected: { badge: "secondary", text: "text-muted-foreground", icon: CircleSlashIcon },
  "not-started": { badge: "secondary", text: "text-muted-foreground", icon: CircleDashedIcon },
} as const satisfies Record<StatusKey, { badge: string; text: string; icon: LucideIcon }>;

const STATUS_OF_STATE = {
  proposed: "needs-you",
  accepted: "ready",
  in_progress: "in-progress",
  landed: "merged",
  on_dev: "merged",
  released: "needs-you",
  done: "done",
  rejected: "rejected",
} as const satisfies Record<WorkRowView["state"], StatusKey>;

export interface ItemStatus {
  readonly key: StatusKey;
  readonly label: string;
}

/** What a person sees as an item's status: above all, whether it waits for their yes. */
export function itemStatus(row: WorkRowView): ItemStatus {
  // A Feature whose Stories are all Done is only Ready by its state, but waits to be marked Done.
  const needsYou = nextStep(row).actions.some(
    (action) => action === "accept" || action === "mark-done",
  );
  if (needsYou) return { key: "needs-you", label: "Needs your yes" };
  return { key: STATUS_OF_STATE[row.state], label: row.stateLabel };
}

/** A Task's status as its Story or Bug lists it. */
export function taskStatus(state: MoorageWorkState): ItemStatus {
  if (state === "to_do") return { key: "not-started", label: "To do" };
  if (state === "dropped") return { key: "rejected", label: "Dropped" };
  if (state === "landed") return { key: "merged", label: "Merged" };
  return { key: "done", label: "Done" };
}

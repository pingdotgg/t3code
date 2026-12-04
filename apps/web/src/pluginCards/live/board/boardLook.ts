import type {
  PluginBoardLane,
  PluginCheckState,
  PluginInitiativePartStatus,
  PluginStepState,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClockIcon,
  FileTextIcon,
  MessageCircleQuestionIcon,
  PauseIcon,
  ShieldCheckIcon,
  ShieldEllipsisIcon,
  SignpostIcon,
  TriangleAlertIcon,
  UnplugIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

import type { BoardCardStatus } from "./boardCard.logic";

export interface BoardLook {
  readonly icon: LucideIcon;
  readonly className: string;
}

export const PART_STATUS_LOOK: Readonly<Record<PluginInitiativePartStatus, BoardLook>> = {
  planned: { icon: CircleIcon, className: "text-muted-foreground" },
  briefed: { icon: FileTextIcon, className: "text-muted-foreground" },
  specced: { icon: CircleDotDashedIcon, className: "text-muted-foreground" },
  queued: { icon: ClockIcon, className: "text-muted-foreground" },
  running: { icon: CircleDashedIcon, className: "text-info-foreground" },
  gating: { icon: ShieldEllipsisIcon, className: "text-info-foreground" },
  "gate-fail": { icon: CircleAlertIcon, className: "text-destructive-foreground" },
  "gate-pass": { icon: ShieldCheckIcon, className: "text-info-foreground" },
  "mr-open": { icon: PullRequestGlyph.pullRequest, className: "text-info-foreground" },
  merged: { icon: CircleCheckIcon, className: "text-success-foreground" },
};

export const PHASE_STATE_LOOK: Readonly<Record<PluginStepState, BoardLook>> = {
  done: { icon: CircleCheckIcon, className: "text-success-foreground" },
  running: { icon: CircleDashedIcon, className: "text-info-foreground" },
  failed: { icon: CircleAlertIcon, className: "text-destructive-foreground" },
  pending: { icon: CircleIcon, className: "text-muted-foreground" },
  stale: { icon: CircleDotDashedIcon, className: "text-muted-foreground" },
};

export const CHECK_STATE_LOOK: Readonly<Record<PluginCheckState, BoardLook>> = {
  pass: { icon: CircleCheckIcon, className: "text-success-foreground" },
  fail: { icon: CircleXIcon, className: "text-destructive-foreground" },
  running: { icon: CircleDashedIcon, className: "text-info-foreground" },
  pending: { icon: CircleIcon, className: "text-muted-foreground" },
  stale: { icon: CircleDotDashedIcon, className: "text-muted-foreground" },
  skipped: { icon: CircleSlashIcon, className: "text-muted-foreground" },
};

export const PHASE_SEGMENT_CLASS: Readonly<Record<PluginStepState, string>> = {
  pending: "bg-muted-foreground/22",
  stale: "bg-muted-foreground/22",
  done: "bg-foreground/60",
  running: "bg-info",
  failed: "bg-destructive-foreground",
};

/** The sidebar thread row's icons and colours for the same states. */
export const BOARD_CARD_STATUS_LOOK: Readonly<
  Record<Exclude<BoardCardStatus["kind"], "closed" | "idle" | "age">, BoardLook>
> = {
  working: { icon: CircleDashedIcon, className: "text-info-foreground" },
  input: { icon: MessageCircleQuestionIcon, className: "text-indigo-600 dark:text-indigo-300" },
  decision: { icon: SignpostIcon, className: "text-warning-foreground" },
  failed: { icon: CircleAlertIcon, className: "text-error-foreground" },
  stuck: { icon: TriangleAlertIcon, className: "text-warning-foreground" },
  offline: { icon: UnplugIcon, className: "text-muted-foreground" },
  ceiling: { icon: PauseIcon, className: "text-muted-foreground" },
};

export function useBoardLaneLabels(): Readonly<Record<PluginBoardLane, string>> {
  const gt = useGT();
  return {
    parked: gt("Parked", { $context: "board column" }),
    later: gt("Later", { $context: "board column" }),
    next: gt("Next", { $context: "board column" }),
    now: gt("Now", { $context: "board column" }),
    done: gt("Done", { $context: "board column" }),
  };
}

const WHOLE_USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/** Cards round to whole dollars; the initiative page keeps the cents. */
export function formatWholeUsd(usd: number): string {
  return WHOLE_USD.format(usd);
}

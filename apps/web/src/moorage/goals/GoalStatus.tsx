import {
  ArchiveIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import type { Goal } from "../products/data";
import { statusOf, type GoalStatus } from "./goal";

const ICON: Record<GoalStatus, { readonly icon: LucideIcon; readonly tone: string }> = {
  "on-track": { icon: CircleCheckIcon, tone: "text-success-foreground" },
  slipping: { icon: TriangleAlertIcon, tone: "text-destructive-foreground" },
  "off-track": { icon: CircleAlertIcon, tone: "text-destructive-foreground" },
  "not-measured": { icon: CircleDashedIcon, tone: "text-muted-foreground" },
};

/** A shape of its own for each, so that colour is never the only difference. */
export function GoalStatusIcon({
  goal,
  className,
}: {
  readonly goal: Goal;
  readonly className?: string;
}) {
  const { icon: Icon, tone } = goal.retired
    ? { icon: ArchiveIcon, tone: "text-muted-foreground" }
    : ICON[statusOf(goal)];
  return <Icon aria-hidden className={cn("shrink-0", tone, className)} />;
}

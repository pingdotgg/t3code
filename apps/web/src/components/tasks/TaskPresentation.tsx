import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { msg, T } from "gt-react";

import { resolveThreadStatusPill, type ThreadStatusPill } from "../Sidebar.logic";
import { ThreadStatusLabel } from "../ThreadStatusIndicators";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ReactElement } from "react";

const IDLE_PILL: ThreadStatusPill = {
  label: msg("Idle"),
  colorClass: "text-muted-foreground",
  dotClass: "bg-muted-foreground/50",
  pulse: false,
};

/** The sidebar's status, or Idle where the sidebar shows none. */
export function TaskStatus({
  shell,
  compact = false,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly compact?: boolean;
}) {
  return (
    <ThreadStatusLabel
      status={resolveThreadStatusPill({ thread: shell }) ?? IDLE_PILL}
      compact={compact}
    />
  );
}

export function WorkerTag() {
  return (
    <Badge variant="info" size="sm">
      <T context="tag on a thread a manager thread started to do part of a task">worker</T>
    </Badge>
  );
}

/** One line of text cut at the end, with the whole text in a tooltip. */
export function TruncatedText(props: {
  readonly text: string;
  readonly render: ReactElement<{ className?: string }>;
}) {
  return (
    <SharedTooltipTrigger render={props.render} label={props.text}>
      {props.text}
    </SharedTooltipTrigger>
  );
}

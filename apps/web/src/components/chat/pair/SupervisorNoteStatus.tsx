import { useGT } from "gt-react";
import {
  CheckIcon,
  ClockIcon,
  type LucideIcon,
  Redo2Icon,
  SendIcon,
  TriangleAlertIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import type { PairNoteReadState } from "./pairView.logic";

const ICONS: Record<PairNoteReadState, LucideIcon> = {
  sending: SendIcon,
  queued: ClockIcon,
  steering: Redo2Icon,
  read: CheckIcon,
  "not-delivered": TriangleAlertIcon,
};

export function SupervisorNoteStatus({ state }: { readonly state: PairNoteReadState | null }) {
  const gt = useGT();
  if (state === null) return null;
  const Icon = ICONS[state];
  const label = {
    sending: gt({ context: "a message to the driver that RuCode has not confirmed" })`Sending`,
    queued: gt`Queued · waiting to be read`,
    steering: gt`Steer · waiting to be read`,
    read: gt({ context: "the driver has read the supervisor's message" })`Read`,
    "not-delivered": gt({ context: "a message to the driver that failed" })`Not delivered`,
  }[state];
  const className = cn(
    "me-1 flex items-center justify-end gap-1 text-xs leading-none",
    state === "not-delivered" ? "text-warning-foreground" : "text-muted-foreground",
  );
  const content = (
    <>
      <Icon aria-hidden="true" className="size-3" />
      {label}
    </>
  );
  const explanation =
    state === "steering"
      ? gt`The driver reads a steer between steps, after a running command finishes.`
      : state === "queued"
        ? gt`The driver reads this when its current turn ends.`
        : null;
  return explanation === null ? (
    <div className={className} data-supervisor-note-state={state}>
      {content}
    </div>
  ) : (
    <SharedTooltipTrigger
      render={<div tabIndex={0} className={className} data-supervisor-note-state={state} />}
      label={explanation}
    >
      {content}
    </SharedTooltipTrigger>
  );
}

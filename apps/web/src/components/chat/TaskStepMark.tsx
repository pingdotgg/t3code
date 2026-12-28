import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import { msg, useMessages, type Msg } from "gt-react";

import { CheckIcon, CircleDotIcon, CircleIcon, type LucideIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { TraceSignal } from "./TraceSignal";
import type { TracePattern } from "./TraceSignal.logic";

type StepStatus = OrchestrationV2PlanStep["status"];

const STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<StepStatus, string | Msg>;

const STATUS_PATTERN = {
  pending: "wait",
  running: "work",
  completed: "done",
} satisfies Record<StepStatus, TracePattern>;

const STATUS_ICON = {
  pending: CircleIcon,
  running: CircleDotIcon,
  completed: CheckIcon,
} satisfies Record<StepStatus, LucideIcon>;

/** Still even while running: a stopped or older task list can keep a running step forever. */
export function TaskStepMark({ status }: { readonly status: StepStatus }) {
  const m = useMessages();
  const icons = useClientSettings((settings) => settings.finishedStepMarks === "icons");
  const Icon = STATUS_ICON[status];
  const className = cn(
    "size-3.5",
    status === "running" ? "text-foreground" : "text-muted-foreground",
  );
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {icons ? (
        <Icon aria-hidden="true" className={className} />
      ) : (
        <TraceSignal pattern={STATUS_PATTERN[status]} className={className} />
      )}
      <span className="sr-only">{m(STATUS_LABEL[status])}: </span>
    </span>
  );
}

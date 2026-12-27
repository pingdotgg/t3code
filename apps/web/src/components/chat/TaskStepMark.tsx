import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import { msg, useMessages, type Msg } from "gt-react";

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

/** Still even while running: a stopped or older task list can keep a running step forever. */
export function TaskStepMark({ status }: { readonly status: StepStatus }) {
  const m = useMessages();
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      <TraceSignal
        pattern={STATUS_PATTERN[status]}
        className={status === "running" ? "size-3.5 text-foreground" : "size-3.5"}
      />
      <span className="sr-only">{m(STATUS_LABEL[status])}: </span>
    </span>
  );
}

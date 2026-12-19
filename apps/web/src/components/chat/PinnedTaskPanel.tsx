import { T, useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, CircleIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { type TaskListPlan } from "../../session-logic";

/** The agent's latest task list, pinned above the composer; collapses to a one-line summary. */
export function PinnedTaskPanel({ plan }: { readonly plan: TaskListPlan }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const total = plan.steps.length;
  const current = plan.steps.find((step) => step.status === "running") ?? plan.steps.find((step) => step.status === "pending");
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);

  return (
    <div
      data-pinned-task-panel
      className="mx-2 mb-2 overflow-hidden rounded-2xl border border-[#26262a] bg-[#0f0f10] shadow-[0_10px_30px_rgba(0,0,0,0.55)]">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? gt`Collapse tasks` : gt`Expand tasks`}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2 px-3.5 pt-3 pb-2 text-left"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-[#8f8f97] transition-transform", !expanded && "-rotate-90")}
        />
        <span className="text-[13px] font-medium text-[#e2e2e8]"><T>Tasks</T></span>
        <span className="text-xs text-[#8ab4ff] tabular-nums">
          {done}/{total}
        </span>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-[#63636c]">
          {current?.text ?? <T>All done</T>}
        </span>
      </button>
      <div className="mx-3.5 mb-1.5 h-[3px] overflow-hidden rounded-full bg-[#1b1b1e]">
        <div
          className="h-full rounded-full bg-[linear-gradient(90deg,#4c8dff,#a855f7)]"
          style={{ width: `${percent}%` }}
        />
      </div>
      {expanded ? (
        <ul className="flex max-h-56 flex-col gap-px overflow-y-auto px-[7px] pb-2.5">
          {plan.steps.map((step) => (
            <li
              key={step.id}
              className={cn(
                "flex items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] leading-snug",
                step.status === "completed" && "text-[#8f8f97]",
                step.status === "running" && "bg-[rgba(76,141,255,0.10)] text-[#f0f0f4]",
                step.status === "pending" && "text-[#84848c]",
              )}
            >
              <span className="sr-only">
                {step.status === "completed" ? <T>Completed</T> : step.status === "running" ? <T>Running</T> : <T>Pending</T>}
              </span>
              <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center" aria-hidden>
                {step.status === "completed" ? (
                  <CheckIcon aria-hidden className="size-3.5 text-[#3fb950]" strokeWidth={2.6} />
                ) : step.status === "running" ? (
                  <span className="size-3 animate-spin rounded-full border-[1.6px] border-[rgba(76,141,255,0.25)] border-t-[#4c8dff]" />
                ) : (
                  <CircleIcon aria-hidden className="size-3.5 text-[#5b5b63]" />
                )}
              </span>
              <span className="min-w-0 flex-1 wrap-anywhere">{step.text}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

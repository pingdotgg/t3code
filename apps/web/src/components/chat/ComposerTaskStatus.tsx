import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckCircle2Icon, CircleIcon, ListTodoIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerRequestCard } from "./ComposerRequestCard";

const MAX_SEGMENTED_TASK_BARS = 12;

export function ComposerTaskStatus({ steps }: { steps: ReadonlyArray<OrchestrationV2PlanStep> }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (!steps.length) return null;
  const completed = steps.filter((step) => step.status === "completed").length;
  const running = steps.filter((step) => step.status === "running").length;
  const current = steps.find((step) => step.status === "running");
  const allCompleted = completed === steps.length;
  const completedPercent = (completed / steps.length) * 100;
  const runningPercent = (running / steps.length) * 100;
  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      render={<ComposerRequestCard.Root data-chat-composer-tasks="true" />}
    >
      <ComposerRequestCard.Header
        render={<CollapsibleTrigger render={<button type="button" />} />}
        icon={
          allCompleted ? (
            <CheckCircle2Icon className="text-success-foreground" />
          ) : (
            <ListTodoIcon className="text-muted-foreground" />
          )
        }
        title={gt({ context: "heading of the agent's task list" })`Tasks`}
        sub={
          allCompleted ? (
            <span className="@max-[460px]/composer-surface:hidden">
              {gt({ context: "status when every task in the list is done" })`All completed`}
            </span>
          ) : expanded ? null : (
            current?.text
          )
        }
        trailing={
          <>
            {!expanded && !allCompleted ? (
              steps.length <= MAX_SEGMENTED_TASK_BARS ? (
                <span className="me-2 flex max-w-28 items-center gap-1 sm:max-w-44" aria-hidden>
                  {steps.map((step) => (
                    <span
                      key={step.id}
                      className={cn(
                        "h-1 w-5 min-w-2 shrink rounded-full",
                        step.status === "completed"
                          ? "bg-muted-foreground/75"
                          : step.status === "running"
                            ? "bg-info-foreground/85"
                            : "bg-muted-foreground/15",
                      )}
                    />
                  ))}
                </span>
              ) : (
                <span
                  className="me-2 flex h-1 w-28 overflow-hidden rounded-full bg-muted-foreground/15 sm:w-44"
                  aria-hidden
                >
                  {completedPercent > 0 ? (
                    <span
                      className="h-full bg-muted-foreground/75"
                      style={{ width: `${completedPercent}%` }}
                    />
                  ) : null}
                  {runningPercent > 0 ? (
                    <span
                      className="h-full bg-info-foreground/85"
                      style={{ width: `${runningPercent}%` }}
                    />
                  ) : null}
                </span>
              )
            ) : null}
            <span className="me-1 text-dim-foreground tabular-nums">
              {completed}/{steps.length}
            </span>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </>
        }
      />
      <CollapsiblePanel>
        <ol className="grid gap-2 ps-2.5 pe-3.25 pb-2 text-meta">
          {steps.map((step) => (
            <li
              key={step.id}
              className={cn(
                "flex min-w-0 items-center gap-2",
                step.status === "pending" ? "text-dim-foreground" : "text-muted-foreground",
              )}
            >
              {step.status === "completed" ? (
                <CheckCircle2Icon aria-hidden className="size-3 shrink-0 text-success-foreground" />
              ) : step.status === "running" ? (
                <CircleIcon aria-hidden className="size-3 shrink-0 text-info-foreground" />
              ) : (
                <CircleIcon aria-hidden className="size-3 shrink-0" />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  step.status === "running" && "text-foreground/90",
                )}
              >
                {step.text}
              </span>
              <span className="text-dim-foreground tabular-nums">
                {step.status === "running"
                  ? gt({ context: "task step that is running" })`now`
                  : step.durationMs !== undefined
                    ? gt({
                        context: "elapsed time, seconds",
                      })`${{ seconds: Math.round(step.durationMs / 1000) }}s`
                    : null}
              </span>
            </li>
          ))}
        </ol>
      </CollapsiblePanel>
    </Collapsible>
  );
}

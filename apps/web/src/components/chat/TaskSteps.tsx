import { taskStepStatus } from "@t3tools/client-runtime/task-progress";
import type {
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  ListChecksIcon,
  ListTodoIcon,
  RouteIcon,
} from "lucide-react";
import { useState } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { textDirection } from "~/textDirection";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../ui/trace";

type Steps = { steps: ReadonlyArray<OrchestrationV2PlanStep> };

export function TaskStep({
  step,
  showPercent,
}: {
  step: OrchestrationV2PlanStep;
  showPercent?: boolean;
}) {
  const m = useMessages();
  const [open, setOpen] = useState<boolean>();
  const running = step.status === "running";
  const completed = step.status === "completed";
  const Icon = completed ? CircleCheckIcon : running ? CircleDotIcon : CircleIcon;
  const [title, ...details] = step.text.split(/\r\n?|\n/);
  const line = (
    <TraceLine status={completed ? undefined : step.status}>
      <TraceIcon>
        <Icon />
      </TraceIcon>
      <TraceTitle wrap>
        <span className="sr-only">{m(taskStepStatus[step.status])}: </span>
        <bdi dir={textDirection(step.text)}>{title}</bdi>
      </TraceTitle>
      {showPercent && step.percent !== undefined ? (
        <TraceDescription>{completed ? 100 : step.percent}%</TraceDescription>
      ) : null}
      {step.durationMs !== undefined ? (
        <TraceDescription>{formatDuration(step.durationMs, m)}</TraceDescription>
      ) : null}
    </TraceLine>
  );
  if (details.length === 0) return line;
  return (
    <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted>
        <Trace>
          {details.map((detail, index) =>
            detail.trim() ? (
              // oxlint-disable-next-line react/no-array-index-key -- repeated lines within one provider step have no identifiers
              <TraceLine key={index}>
                <TraceTitle wrap>
                  <bdi dir={textDirection(detail)}>{detail}</bdi>
                </TraceTitle>
              </TraceLine>
            ) : null,
          )}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function TaskSteps({ steps }: Steps) {
  const showPercent = useClientSettings((settings) => settings.showTaskPercentage);
  return (
    <Trace role="list" data-plan-steps="">
      {steps.map((step) => (
        <div
          role="listitem"
          key={step.id}
          aria-current={step.status === "running" ? "step" : undefined}
        >
          <TaskStep step={step} showPercent={showPercent} />
        </div>
      ))}
    </Trace>
  );
}

function QueueSection({ steps, completed }: Steps & { completed: boolean }) {
  const gt = useGT();
  if (steps.length === 0) return null;
  return (
    <TraceCollapsible defaultOpen={!completed}>
      <TraceCollapsibleTrigger>
        <TraceLine>
          <TraceIcon>{completed ? <ListChecksIcon /> : <ListTodoIcon />}</TraceIcon>
          <TraceTitle>{completed ? gt`Completed` : gt`Remaining`}</TraceTitle>
          <TraceDescription>{steps.length}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <TaskSteps steps={steps} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export function Plan({
  item,
  visibility,
}: {
  item: Extract<OrchestrationV2TurnItem, { type: "todo_list" }>;
  visibility: string | undefined;
}) {
  const gt = useGT();
  const remaining = item.steps.filter((step) => step.status !== "completed");
  const completed = item.steps.filter((step) => step.status === "completed");
  const done = completed.length;
  const total = item.steps.length;
  const running = remaining.some((step) => step.status === "running");
  const title = item.title?.trim() || gt({ context: "noun" })`Plan`;
  return (
    <Trace data-v2-item-type="todo_list" data-v2-item-visibility={visibility}>
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger data-work-entry-id={item.id}>
          <TraceLine status={running ? "running" : undefined}>
            <TraceIcon>
              <RouteIcon />
            </TraceIcon>
            <TraceTitle wrap>
              <bdi dir={textDirection(title)}>{title}</bdi>
            </TraceTitle>
            <TraceDescription>{gt`${{ done }} of ${{ total }} done`}</TraceDescription>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <div className="max-h-80 overflow-auto" data-todo-queue="">
            <Trace>
              {item.explanation ? (
                <p
                  dir={textDirection(item.explanation)}
                  className="text-xs leading-relaxed whitespace-pre-wrap"
                >
                  {item.explanation}
                </p>
              ) : null}
              <QueueSection steps={remaining} completed={false} />
              <QueueSection steps={completed} completed />
            </Trace>
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

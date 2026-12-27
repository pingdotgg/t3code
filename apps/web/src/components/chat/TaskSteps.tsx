import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import { CheckIcon, CircleDotIcon, CircleIcon, ListTodoIcon } from "lucide-react";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { textDirection } from "~/textDirection";
import { cn } from "~/lib/utils";
import {
  Trace,
  TraceSection,
  TraceIcon,
  TraceTitle,
  TraceLine,
  TraceDescription,
} from "../ui/trace";

const STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], string | Msg>;

type Steps = { steps: ReadonlyArray<OrchestrationV2PlanStep> };

export function TaskSteps({ steps }: Steps) {
  const m = useMessages();
  return (
    <Trace>
      <ol data-slot="plan-steps" className="space-y-1.5 py-1">
        {steps.map((step) => {
          const completed = step.status === "completed";
          const running = step.status === "running";
          const Icon = completed ? CheckIcon : running ? CircleDotIcon : CircleIcon;
          return (
            <li key={step.id} aria-current={running ? "step" : undefined}>
              <TraceLine status={completed ? undefined : step.status}>
                <TraceIcon>
                  <Icon
                    aria-hidden
                    className={cn(
                      "mt-0.5 size-3.5 shrink-0",
                      completed ? "text-success" : running ? "text-primary" : "text-icon-muted",
                    )}
                  />
                </TraceIcon>
                <TraceTitle wrap>
                  <span className="sr-only">{m(STATUS_LABEL[step.status])}: </span>
                  <bdi dir={textDirection(step.text)}>{step.text}</bdi>
                </TraceTitle>
                {step.durationMs !== undefined ? (
                  <TraceDescription>{formatDuration(step.durationMs, m)}</TraceDescription>
                ) : null}
              </TraceLine>
            </li>
          );
        })}
      </ol>
    </Trace>
  );
}

export function TodoQueue({ steps }: Steps) {
  const gt = useGT();
  const remaining = steps.filter((step) => step.status !== "completed");
  const completed = steps.filter((step) => step.status === "completed");
  return (
    <div data-slot="todo-queue" className="max-h-80 overflow-auto">
      <Trace>
        {remaining.length > 0 ? (
          <TraceSection
            defaultOpen
            label={gt`Remaining`}
            count={remaining.length}
            icon={<ListTodoIcon aria-hidden className="size-3.5 shrink-0" />}
          >
            <TaskSteps steps={remaining} />
          </TraceSection>
        ) : null}
        {completed.length > 0 ? (
          <TraceSection
            defaultOpen={remaining.length === 0}
            label={gt`Completed`}
            count={completed.length}
            icon={<CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />}
          >
            <TaskSteps steps={completed} />
          </TraceSection>
        ) : null}
      </Trace>
    </div>
  );
}

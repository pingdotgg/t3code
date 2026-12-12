import { msg, useMessages, type Msg } from "gt-react";

import { cn } from "~/lib/utils";
import type { GrokTodoStep } from "../../grokTodoPlan";

const STATUS: Record<
  GrokTodoStep["status"],
  { readonly mark: string; readonly label: string | Msg }
> = {
  pending: { mark: "○", label: msg({ context: "task status" })`Pending` },
  running: { mark: "◉", label: msg({ context: "task status" })`In progress` },
  completed: { mark: "✓", label: msg({ context: "task status" })`Completed` },
  cancelled: { mark: "–", label: msg({ context: "task status" })`Cancelled` },
};

export function TodoChecklist(props: {
  readonly steps: ReadonlyArray<GrokTodoStep>;
  readonly className?: string;
}) {
  const m = useMessages();
  return (
    <ul className={cn("space-y-0.5 text-sm", props.className)}>
      {props.steps.map((step, index) => (
        <li
          // oxlint-disable-next-line react/no-array-index-key -- Step ids can repeat, and the todo-N fallback can collide with one. These rows have no local state.
          key={`${index}:${step.id}`}
          className="flex min-w-0 gap-2"
        >
          <span className="w-3 shrink-0 text-muted-foreground" aria-hidden>
            {STATUS[step.status].mark}
          </span>
          <span
            className={
              step.status === "completed" || step.status === "cancelled"
                ? "min-w-0 text-muted-foreground"
                : "min-w-0 text-foreground"
            }
          >
            <span className="sr-only">{`${m(STATUS[step.status].label)}: `}</span>
            {step.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

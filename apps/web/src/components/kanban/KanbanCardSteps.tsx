import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { type KanbanCardKey, useKanbanStore } from "./kanbanStore";
import { KANBAN_STEPS, type KanbanStep } from "./kanbanSteps.logic";

function useStepLabels(): Record<KanbanStep, string> {
  const gt = useGT();
  return {
    request: gt`Request`,
    planning: gt`Planning`,
    work: gt`Work`,
    review: gt`Review`,
    tests: gt`Tests`,
    ready: gt`Ready to ship`,
  };
}

/**
 * A card's progress as six segments. Clicking one sets the step by hand; clicking the step set by
 * hand again lets the card's state lead.
 */
export function KanbanCardSteps(props: {
  readonly cardKey: KanbanCardKey;
  readonly derived: KanbanStep;
}) {
  const gt = useGT();
  const labels = useStepLabels();
  const manual = useKanbanStore((state) => state.cardSteps[props.cardKey] ?? null);
  const setCardStep = useKanbanStore((state) => state.setCardStep);
  const step = manual ?? props.derived;
  const reached = KANBAN_STEPS.indexOf(step);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-0.5" role="group" aria-label={gt`Progress`}>
        {KANBAN_STEPS.map((candidate, index) => (
          <button
            key={candidate}
            type="button"
            aria-label={labels[candidate]}
            aria-pressed={candidate === step}
            onClick={(event) => {
              event.stopPropagation();
              setCardStep(props.cardKey, manual === candidate ? null : candidate);
            }}
            className={cn(
              "h-1.5 flex-1 rounded-xs",
              index <= reached ? "bg-foreground/70" : "bg-foreground/10 hover:bg-foreground/25",
            )}
          />
        ))}
      </div>
      <span className="font-mono text-3xs tracking-wide text-muted-foreground uppercase">
        {labels[step]}
        {manual !== null ? gt` · set by hand` : null}
      </span>
    </div>
  );
}

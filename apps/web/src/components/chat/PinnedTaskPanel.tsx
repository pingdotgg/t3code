import { useGT } from "gt-react";
import { ListTodoIcon } from "lucide-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import type { TaskListPlan } from "../../session-logic";
import { ComposerBanner } from "./ComposerBanner";
import { TaskStepRow } from "./ThreadDetailsTasks";

/** The agent's latest task list, attached to the composer while a step is left to do. */
export function PinnedTaskPanel({ plan }: { readonly plan: TaskListPlan }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const done = plan.steps.filter((step) => step.status === "completed").length;
  const current =
    plan.steps.find((step) => step.status === "running") ??
    plan.steps.find((step) => step.status === "pending");
  if (!current) return null;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <ComposerBanner.Icon>
            <ListTodoIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="shrink-0 font-medium">{gt`Tasks`}</span>
            {expanded ? null : (
              <>
                <ComposerBanner.Separator />
                <span
                  className="min-w-0 flex-1 truncate text-muted-foreground"
                  dir={textDirection(current.text)}
                >
                  {current.text}
                </span>
              </>
            )}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.Count>
              {done}/{plan.steps.length}
            </ComposerBanner.Count>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {expanded ? (
          <ComposerBanner.Scroll className="max-h-48">
            <ul className="relative flex flex-col sm:-ms-1">
              {plan.steps.map((step) => (
                <TaskStepRow key={step.id} step={step} />
              ))}
            </ul>
          </ComposerBanner.Scroll>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

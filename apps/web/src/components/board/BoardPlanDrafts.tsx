import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, ClipboardListIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import type { EnvironmentBoardCard } from "../../state/board";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { draftPlans } from "./boardTasks.logic";

/**
 * Plans agents proposed that wait for the user: a new requirement, or a split of a card that had
 * no tasks. Each opens as its requirement, where it is taken whole or turned down.
 */
export function BoardPlanDrafts({
  cards,
  drafts,
  onOpenCard,
  onOpenThread,
}: {
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly drafts: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  // One line until opened, so the plans waiting never push today's work below the fold.
  const [open, setOpen] = useState(false);
  const plans = draftPlans(cards, drafts);
  const first = plans[0];
  if (first === undefined) return null;
  return (
    <section
      aria-labelledby="board-plan-drafts-heading"
      className="flex flex-col gap-2 rounded-xl border border-dashed border-warning/60 bg-warning-surface px-3 py-2"
    >
      <h3 id="board-plan-drafts-heading" className="text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <ClipboardListIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
          <span className="font-medium text-warning-foreground">
            {gt("Plans waiting for you ({count})", { count: plans.length })}
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {gt("{title} · {count} tasks", {
              title: first.requirement.title,
              count: first.tasks.length,
            })}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {open
              ? gt("Hide", { $context: "plans waiting" })
              : gt("View", { $context: "plans waiting" })}
          </span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
        </button>
      </h3>
      {open
        ? plans.map(({ requirement, tasks, isNew }) => {
            const threadId = requirement.threadIds[0];
            return (
              <div
                key={`${requirement.environmentId}:${requirement.id}`}
                className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate text-sm font-medium">
                  {isNew ? requirement.title : gt("Split “{title}”", { title: requirement.title })}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {gt("{count} tasks", { count: tasks.length })}
                </span>
                {threadId === undefined ? null : (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Open the thread that proposed it")}
                    onClick={() =>
                      onOpenThread({ environmentId: requirement.environmentId, threadId })
                    }
                  >
                    <MessageSquareIcon />
                  </Button>
                )}
                {/* The plan opens as its tasks will be; it is taken or turned down there. */}
                <Button size="xs" variant="outline" onClick={() => onOpenCard(requirement)}>
                  {gt("Review", { $context: "open a plan waiting for the user" })}
                </Button>
              </div>
            );
          })
        : null}
    </section>
  );
}

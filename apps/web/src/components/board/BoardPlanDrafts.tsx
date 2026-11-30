import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  MessageSquareIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { type EnvironmentBoardCard, mutateBoard } from "../../state/board";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { draftPlans } from "./boardTasks.logic";

/**
 * Plans agents proposed that wait for the user: a new requirement, or a split of a card that had
 * no tasks. Taking one puts it on the board; turning it down removes what was proposed.
 */
export function BoardPlanDrafts({
  cards,
  drafts,
  onOpenThread,
}: {
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly drafts: ReadonlyArray<EnvironmentBoardCard>;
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
            const titleOf = new Map(tasks.map((task) => [task.id, task.title]));
            const threadId = requirement.threadIds[0];
            return (
              <article
                key={`${requirement.environmentId}:${requirement.id}`}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {isNew
                      ? requirement.title
                      : gt("Split “{title}”", { title: requirement.title })}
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
                </div>
                <ol className="flex flex-col gap-0.5 text-xs">
                  {tasks.map((task, index) => {
                    const waits = task.blockedBy.flatMap((id) => titleOf.get(id) ?? []);
                    return (
                      <li key={task.id} className="flex min-w-0 items-baseline gap-1.5">
                        <span className="w-4 shrink-0 text-right text-muted-foreground tabular-nums">
                          {index + 1}.
                        </span>
                        <span className="min-w-0 truncate">{task.title}</span>
                        {task.executor === "human" ? (
                          <UserIcon
                            aria-label={gt("For you")}
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                        ) : null}
                        {waits.length > 0 ? (
                          <span className="shrink-0 truncate text-muted-foreground">
                            {gt("after {titles}", { titles: waits.join(", ") })}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ol>
                <div className="flex justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void mutateBoard(
                        requirement.environmentId,
                        { type: "plan.reject", cardId: requirement.id },
                        gt("Could not turn the plan down"),
                      )
                    }
                  >
                    <XIcon />
                    {gt("Not this")}
                  </Button>
                  <Button
                    size="xs"
                    onClick={() =>
                      void mutateBoard(
                        requirement.environmentId,
                        { type: "plan.confirm", cardId: requirement.id },
                        gt("Could not take the plan"),
                      )
                    }
                  >
                    <CheckIcon />
                    {gt("Put it on the board")}
                  </Button>
                </div>
              </article>
            );
          })
        : null}
    </section>
  );
}

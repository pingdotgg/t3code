import type { EnvironmentId, IssueChildren, IssueChildTask } from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { PullRequestMarkdown } from "../pullRequest/PullRequestMarkdown";
import { PullRequestActorLabel } from "../pullRequest/pullRequestPresentation";
import { readablePerson } from "./issueBoard.logic";
import { IssueStateGlyph } from "./issuePresentation";

/** Closed children over all readable children; those the tracker named but withheld are not counted. */
export function doneCount(children: IssueChildren): { done: number; total: number } {
  return {
    done: children.tasks.filter((task) => task.state.category === "closed").length,
    total: children.tasks.length,
  };
}

/** What a task's text is rendered against: the same markdown and HTML path as an issue body. */
export interface IssueChildTaskContext {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

function IssueChildTaskDetails({
  id,
  task,
  context,
  onOpen,
}: {
  id: string;
  task: IssueChildTask;
  context: IssueChildTaskContext;
  onOpen: () => void;
}) {
  const gt = useGT();
  const description = task.description?.trim() ?? "";
  return (
    <div
      id={id}
      role="region"
      aria-label={gt`Details of ${{ task: task.displayKey }}`}
      className="mx-3 mb-2 ml-9 flex flex-col gap-2 rounded-md border border-border/60 bg-muted/30 p-3 text-sm"
    >
      {description.length > 0 ? (
        <PullRequestMarkdown
          text={description}
          cwd={context.cwd}
          environmentId={context.environmentId}
          className="text-sm"
        />
      ) : (
        <p className="text-muted-foreground">
          <T>No description provided.</T>
        </p>
      )}
      {task.descriptionTruncated ? (
        <p className="text-xs text-muted-foreground">
          <T>Description shortened. Open the task for the full text.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <IssueStateGlyph state={task.state} />
          {task.state.name}
        </span>
        {task.assignees.length === 0 ? (
          <span>
            <T>Unassigned</T>
          </span>
        ) : (
          task.assignees.map((actor) => (
            <PullRequestActorLabel key={actor.login} actor={actor} person={readablePerson(actor)} />
          ))
        )}
        <span className="flex-1" />
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Open ${{ task: task.displayKey }}`}
          onClick={onOpen}
        >
          <T>Open</T>
        </Button>
      </div>
    </div>
  );
}

/**
 * The sub-tasks of one story. A row's title opens the task in the right panel; its chevron
 * shows the task's text, state and assignee in place.
 */
export function IssueChildTasks({
  children,
  context,
  isSelected,
  onOpen,
}: {
  children: IssueChildren;
  context: IssueChildTaskContext;
  /** Whether the task is the issue open in the right panel. */
  isSelected?: (key: string) => boolean;
  onOpen: (key: string) => void;
}) {
  const gt = useGT();
  const baseId = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return (
    <ul className="flex flex-col">
      {children.tasks.map((task) => {
        const open = expanded.has(task.key);
        const detailsId = `${baseId}-${task.key}`;
        return (
          <li key={task.key}>
            <div className="flex min-w-0 items-center">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={open ? detailsId : undefined}
                aria-label={
                  open
                    ? gt`Hide details of ${{ task: task.displayKey }}`
                    : gt`Show details of ${{ task: task.displayKey }}`
                }
                onClick={() => toggle(task.key)}
                className="ml-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-3.5 transition-transform", open && "rotate-90")}
                />
              </button>
              <button
                type="button"
                aria-current={isSelected?.(task.key) ? "true" : undefined}
                onClick={() => onOpen(task.key)}
                className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent/60 aria-[current=true]:bg-accent"
              >
                <IssueStateGlyph state={task.state} />
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {task.displayKey}
                </span>
                <span className="truncate">{task.title}</span>
              </button>
            </div>
            {open ? (
              <IssueChildTaskDetails
                id={detailsId}
                task={task}
                context={context}
                onOpen={() => onOpen(task.key)}
              />
            ) : null}
          </li>
        );
      })}
      {children.hiddenCount > 0 ? (
        <li className="px-3 py-1 text-xs text-muted-foreground">
          {gt`${{ count: children.hiddenCount }} hidden`}
        </li>
      ) : null}
    </ul>
  );
}

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import { part, plural, T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  FileTextIcon,
  GitBranchIcon,
  MessageCircleQuestionIcon,
  PlusIcon,
} from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { useProject, useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { ChildThreadApprovals } from "../chat/ChildThreadApprovals";
import { formatCompactPreview } from "../chat/ThreadSubagentsPanel";
import { RelativeTimeLabel, WorkingDuration } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { NewTaskDialog } from "./NewTaskDialog";
import type { Task, TaskWorker } from "./tasks.logic";
import { useOpenTaskThread } from "./taskSpecs";
import {
  SpecInWorktreeReason,
  SubtaskTag,
  TaskStatus,
  TruncatedText,
  WorkerTag,
} from "./TaskPresentation";
import { resolveWorkingStartedAt } from "../Sidebar.logic";

const DEPTH_MARGIN = ["", "ms-6", "ms-12"] as const;

/** A worker or a subtask thread under its task. */
function ThreadCard(props: {
  readonly worker: TaskWorker;
  readonly tag: ReactNode;
  readonly specPath?: string | undefined;
}) {
  const gt = useGT();
  const openThread = useOpenTaskThread();
  const ref = scopeThreadRef(props.worker.shell.environmentId, props.worker.shell.id);
  // The live shell: preview and elapsed time move while the thread streams.
  const shell = useThreadShell(ref) ?? props.worker.shell;
  // The parent's task record carries the worker's progress and result.
  const parentThreadId = shell.lineage.parentThreadId;
  const task = useQuietThreadProjection(
    parentThreadId === null ? null : scopeThreadRef(shell.environmentId, parentThreadId),
  )?.projection.subagents.findLast((subagent) => subagent.childThreadId === shell.id);
  const preview = task === undefined ? null : formatCompactPreview(subagentDetailPreview(task));
  const running = threadRuntimeIsActive(shell.runtime);
  const checkout = shell.worktreePath ?? shell.branch;
  return (
    <article
      aria-label={shell.title}
      className={`rounded-xl border bg-card p-3 ${DEPTH_MARGIN[Math.min(props.worker.depth, DEPTH_MARGIN.length - 1)]}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <TaskStatus shell={shell} />
        {props.tag}
        <TruncatedText
          text={shell.title}
          render={<h4 dir="auto" className="min-w-0 flex-1 truncate font-medium text-sm" />}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={() => openThread(ref, shell.worktreePath === null ? props.specPath : undefined)}
        >
          <T>Open</T>
          <ArrowUpRightIcon />
        </Button>
      </div>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <span className="truncate font-mono">{shell.modelSelection.model}</span>
        {checkout ? (
          <span className="inline-flex min-w-0 items-center gap-1">
            <GitBranchIcon aria-hidden className="size-3 shrink-0" />
            <TruncatedText text={shell.branch ?? checkout} render={<span className="truncate" />} />
          </span>
        ) : null}
        <span className="whitespace-nowrap tabular-nums">
          {running ? (
            <WorkingDuration
              environmentId={shell.environmentId}
              startedAt={resolveWorkingStartedAt(shell)}
            />
          ) : (
            <RelativeTimeLabel timestamp={shell.updatedAt} />
          )}
        </span>
      </div>
      {preview ? (
        <p dir="auto" className="mt-2 line-clamp-2 select-text text-muted-foreground text-sm">
          {preview}
        </p>
      ) : null}
      {shell.hasPendingUserInput ? (
        <div className="mt-2 flex items-center gap-2 rounded-lg bg-info/8 px-3 py-2 text-info-foreground text-sm dark:bg-info/16">
          <MessageCircleQuestionIcon aria-hidden className="size-4 shrink-0" />
          <span className="flex-1">
            <T>This worker is waiting for your answer.</T>
          </span>
          <Button
            size="sm"
            onClick={() => openThread(ref)}
            aria-label={gt`Answer ${{ title: shell.title }}`}
          >
            <T>Answer</T>
          </Button>
        </div>
      ) : null}
    </article>
  );
}

export function TaskDetail(props: { readonly task: Task; readonly projectName: string }) {
  const gt = useGT();
  const openThread = useOpenTaskThread();
  const managerRef = scopeThreadRef(props.task.manager.environmentId, props.task.manager.id);
  const manager = useThreadShell(managerRef) ?? props.task.manager;
  const project = useProject(scopeProjectRef(manager.environmentId, manager.projectId));
  const [newSubtaskOpen, setNewSubtaskOpen] = useState(false);
  const count = props.task.workers.length;
  const specPath = props.task.spec?.path;
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4 sm:p-6">
      <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <TruncatedText
          text={manager.title}
          render={<h2 dir="auto" className="min-w-0 flex-1 truncate font-semibold text-lg" />}
        />
        <TaskStatus shell={manager} />
        {specPath === undefined ? null : (
          <SharedTooltipTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                disabled={manager.worktreePath !== null}
                onClick={() => openThread(managerRef, specPath)}
              />
            }
            label={manager.worktreePath === null ? specPath : <SpecInWorktreeReason />}
          >
            <FileTextIcon aria-hidden />
            <T context="button, opens the task's spec file">Spec</T>
          </SharedTooltipTrigger>
        )}
        <Button size="sm" variant="outline" onClick={() => openThread(managerRef)}>
          <T>Open manager</T>
          <ArrowUpRightIcon />
        </Button>
        <p className="basis-full truncate text-muted-foreground text-xs">{props.projectName}</p>
      </header>
      <ChildThreadApprovals threadRef={managerRef} />
      <section aria-labelledby="task-subtasks-heading" className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h3 id="task-subtasks-heading" className="flex-1 font-medium text-sm">
            <T context="section title, smaller tasks under a task">Subtasks</T>
          </h3>
          <SharedTooltipTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                disabled={project === null}
                onClick={() => setNewSubtaskOpen(true)}
              />
            }
            label={project === null ? gt`The task's project is not available.` : null}
          >
            <PlusIcon />
            <T>New subtask</T>
          </SharedTooltipTrigger>
        </div>
        {props.task.subtasks.map((subtask) => (
          <Fragment key={subtask.key}>
            <ThreadCard
              worker={{ shell: subtask.manager, depth: 0 }}
              tag={<SubtaskTag />}
              specPath={subtask.spec?.path}
            />
            {subtask.workers.map((worker) => (
              <ThreadCard
                key={worker.shell.id}
                worker={{ ...worker, depth: worker.depth + 1 }}
                tag={<WorkerTag />}
              />
            ))}
          </Fragment>
        ))}
      </section>
      <section aria-labelledby="task-workers-heading" className="flex flex-col gap-2">
        <h3 id="task-workers-heading" className="font-medium text-sm">
          {gt`${plural(
            { count },

            { one: part`${{ count }} worker`, other: part`${{ count }} workers` },
          )}`}
        </h3>
        {count === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>The manager has not started a worker yet.</T>
          </p>
        ) : null}
        {props.task.workers.map((worker) => (
          <ThreadCard key={worker.shell.id} worker={worker} tag={<WorkerTag />} />
        ))}
      </section>
      <NewTaskDialog
        parent={
          project === null
            ? null
            : { threadId: manager.id, project, modelSelection: manager.modelSelection }
        }
        open={newSubtaskOpen}
        onOpenChange={setNewSubtaskOpen}
        onCreated={openThread}
      />
    </div>
  );
}

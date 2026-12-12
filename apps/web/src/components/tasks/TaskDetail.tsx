import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  FileTextIcon,
  GitBranchIcon,
  MessageCircleQuestionIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useProject, useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChildThreadApprovals } from "../chat/ChildThreadApprovals";
import { formatCompactPreview } from "../chat/ThreadSubagentsPanel";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { RelativeTimeLabel, WorkingDuration } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { NewTaskDialog } from "./NewTaskDialog";
import {
  taskSessions,
  taskSpecPath,
  type Task,
  type TaskSessionKind,
  type TaskWorker,
} from "./tasks.logic";
import { refreshTaskSpecs, useOpenTaskThread } from "./taskSpecs";
import {
  ForkTag,
  ManagerTag,
  SpecInWorktreeReason,
  SubtaskTag,
  TaskStatus,
  TruncatedText,
  WorkerTag,
} from "./TaskPresentation";
import { resolveWorkingStartedAt } from "../Sidebar.logic";

const DEPTH_MARGIN = ["", "ms-6", "ms-12"] as const;

const SESSION_TAGS: Record<TaskSessionKind, ReactNode> = {
  fork: <ForkTag />,
  worker: <WorkerTag />,
  subtask: <SubtaskTag />,
};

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
            <T>This session is waiting for your answer.</T>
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

/** The task's spec, its wiki: shown here, edited in the manager's side panel. */
function TaskSpecSection(props: {
  readonly task: Task;
  readonly manager: EnvironmentThreadShell;
  readonly project: EnvironmentProject | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenTaskThread();
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const { manager, project } = props;
  const managerRef = scopeThreadRef(manager.environmentId, manager.id);
  const specPath = props.task.spec?.path ?? null;
  const cwd = project?.workspaceRoot ?? "";
  const file = useProjectFileQuery(
    manager.environmentId,
    cwd,
    specPath,
    specPath !== null && project !== null,
  );
  const editReason =
    project === null ? (
      gt`The task's project is not available.`
    ) : manager.worktreePath !== null ? (
      <SpecInWorktreeReason />
    ) : null;

  const addSpec = async () => {
    if (project === null) return;
    setAdding(true);
    const path = taskSpecPath(manager.id, null);
    const written = await writeFile({
      environmentId: manager.environmentId,
      input: { cwd, relativePath: path, contents: `# ${manager.title}\n` },
    });
    setAdding(false);
    if (written._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not add the spec`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(written), m) ?? gt`An error occurred.`,
      });
      return;
    }
    refreshTaskSpecs(manager.environmentId, cwd, null);
    if (manager.worktreePath === null) openThread(managerRef, path);
  };

  return (
    <section aria-labelledby="task-spec-heading" className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 id="task-spec-heading" className="flex-1 font-medium text-sm">
          <T context="section title, the task's spec document">Spec</T>
        </h3>
        {specPath === null ? null : (
          <SharedTooltipTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                disabled={editReason !== null}
                onClick={() => openThread(managerRef, specPath)}
              />
            }
            label={editReason ?? specPath}
          >
            <PencilIcon />
            <T context="button, opens the task's spec file to edit it">Edit</T>
          </SharedTooltipTrigger>
        )}
      </div>
      <div className="rounded-xl border bg-card">
        {specPath === null ? (
          <div className="flex items-center gap-3 p-4">
            <p className="flex-1 text-muted-foreground text-sm">
              <T>This task has no spec yet.</T>
            </p>
            <SharedTooltipTrigger
              render={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={project === null || adding}
                  onClick={() => void addSpec()}
                />
              }
              label={project === null ? gt`The task's project is not available.` : null}
            >
              <FileTextIcon aria-hidden />
              <T>Add spec</T>
            </SharedTooltipTrigger>
          </div>
        ) : file.data !== null ? (
          <FileMarkdownPreview
            cwd={cwd}
            relativePath={specPath}
            text={file.data.contents}
            threadRef={managerRef}
            workspaceMutationId={null}
            className="px-5 py-4"
          />
        ) : file.isPending ? (
          <div role="status" className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
            <Spinner aria-hidden />
            <T>Loading the spec…</T>
          </div>
        ) : (
          <div className="flex items-center gap-3 p-4">
            <p role="alert" className="flex-1 text-destructive-foreground text-sm">
              {file.error ?? gt`Could not read the spec.`}
            </p>
            <Button size="sm" variant="outline" onClick={file.refresh}>
              <RotateCwIcon />
              <T>Retry</T>
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

export function TaskDetail(props: { readonly task: Task; readonly projectName: string }) {
  const gt = useGT();
  const openThread = useOpenTaskThread();
  const managerRef = scopeThreadRef(props.task.manager.environmentId, props.task.manager.id);
  const manager = useThreadShell(managerRef) ?? props.task.manager;
  const project = useProject(scopeProjectRef(manager.environmentId, manager.projectId));
  const [newSubtaskOpen, setNewSubtaskOpen] = useState(false);
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4 sm:p-6">
      <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <TruncatedText
          text={manager.title}
          render={<h2 dir="auto" className="min-w-0 flex-1 truncate font-semibold text-lg" />}
        />
        <TaskStatus shell={manager} />
        <Button size="sm" variant="outline" onClick={() => openThread(managerRef)}>
          <T>Open manager</T>
          <ArrowUpRightIcon />
        </Button>
        <p className="basis-full truncate text-muted-foreground text-xs">{props.projectName}</p>
      </header>
      <ChildThreadApprovals threadRef={managerRef} />
      <TaskSpecSection task={props.task} manager={manager} project={project} />
      <section aria-labelledby="task-sessions-heading" className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h3 id="task-sessions-heading" className="flex-1 font-medium text-sm">
            <T context="section title, every thread of a task">Sessions</T>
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
        <ThreadCard worker={{ shell: manager, depth: 0 }} tag={<ManagerTag />} />
        {taskSessions(props.task).map((session) => (
          <ThreadCard
            key={session.shell.id}
            worker={session}
            tag={SESSION_TAGS[session.kind]}
            specPath={session.specPath}
          />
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

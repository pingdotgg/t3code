import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, GitBranchIcon, MessageCircleQuestionIcon, SendIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { newMessageId } from "../../lib/utils";
import {
  useProject,
  useQuietThreadProjection,
  useQuietThreadVisibleTurnItems,
  useThreadShell,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { ChildThreadApprovals } from "../chat/ChildThreadApprovals";
import { formatCompactPreview } from "../chat/ThreadSubagentsPanel";
import { RelativeTimeLabel, WorkingDuration } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  StoredSpec,
  taskSpecStorageKey,
  specFromManagerPrompt,
  type Task,
  type TaskWorker,
} from "./tasks.logic";
import { TaskStatus, TruncatedText, WorkerTag } from "./TaskPresentation";
import { TaskSpecInput } from "./TaskSpecInput";
import { resolveWorkingStartedAt } from "../Sidebar.logic";

const DEPTH_MARGIN = ["", "ms-6", "ms-12"] as const;

function useOpenThread() {
  const navigate = useNavigate();
  return (ref: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
}

function TaskSpecCard(props: { readonly managerRef: ScopedThreadRef; readonly task: Task }) {
  const gt = useGT();
  const m = useMessages();
  const { manager } = props.task;
  const project = useProject(scopeProjectRef(manager.environmentId, manager.projectId));
  const [stored, setStored] = useLocalStorage(
    taskSpecStorageKey(props.managerRef),
    null,
    StoredSpec,
  );
  const items = useQuietThreadVisibleTurnItems(props.managerRef);
  const firstMessage = items.find(({ item }) => item.type === "user_message")?.item;
  const fromThread =
    firstMessage?.type === "user_message" ? specFromManagerPrompt(firstMessage.text) : "";
  const spec = stored ?? fromThread;
  const [draft, setDraft] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });

  const save = (text: string) => {
    setStored(text);
    setDraft(null);
  };
  const cancel = async () => {
    if (draft !== null && draft !== spec) {
      const discard = await requestConfirmDialog(gt`Discard your changes to the spec?`, {
        variant: "destructive",
      });
      if (discard === false) return;
    }
    setDraft(null);
  };
  const send = async () => {
    const text = (draft ?? spec).trim();
    if (text === "" || sending) return;
    if (draft !== null) save(draft);
    setSending(true);
    const result = await startTurn({
      environmentId: props.managerRef.environmentId,
      input: {
        threadId: props.managerRef.threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: manager.runtimeMode,
        interactionMode: manager.interactionMode,
        createdAt: new Date().toISOString(),
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not send the spec`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
          actionProps: { children: gt`Retry`, onClick: () => void send() },
        }),
      );
      return;
    }
    toastManager.add(stackedThreadToast({ type: "success", title: gt`Spec sent to the manager` }));
  };

  return (
    <section aria-labelledby="task-spec-heading" className="rounded-xl border bg-card">
      <header className="flex items-center gap-2 border-b px-4 py-2">
        <h3 id="task-spec-heading" className="flex-1 font-medium text-sm">
          <T context="the written description of a task">Spec</T>
        </h3>
        {draft === null ? (
          <Button size="sm" variant="ghost" onClick={() => setDraft(spec)}>
            <T>Edit</T>
          </Button>
        ) : (
          <>
            <Button size="sm" variant="ghost" onClick={() => void cancel()}>
              <T>Cancel</T>
            </Button>
            <Button size="sm" variant="outline" onClick={() => save(draft)}>
              <T>Save</T>
            </Button>
          </>
        )}
        <Button
          size="sm"
          disabled={sending || (draft ?? spec).trim() === ""}
          onClick={() => void send()}
        >
          <SendIcon />
          <T>Send spec to manager</T>
        </Button>
      </header>
      <div className="p-4">
        {draft !== null ? (
          <TaskSpecInput
            id="task-spec"
            value={draft}
            onChange={setDraft}
            onSubmit={() => save(draft)}
          />
        ) : spec.trim() === "" ? (
          <p className="text-muted-foreground text-sm">
            <T>No spec yet. Edit to write one.</T>
          </p>
        ) : (
          <div className="max-w-prose select-text">
            <ChatMarkdown text={spec} cwd={project?.workspaceRoot} />
          </div>
        )}
      </div>
    </section>
  );
}

function WorkerCard(props: { readonly worker: TaskWorker }) {
  const gt = useGT();
  const openThread = useOpenThread();
  const ref = scopeThreadRef(props.worker.shell.environmentId, props.worker.shell.id);
  // The live shell: preview and elapsed time move while the worker streams.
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
        <WorkerTag />
        <TruncatedText
          text={shell.title}
          render={<h4 dir="auto" className="min-w-0 flex-1 truncate font-medium text-sm" />}
        />
        <Button size="sm" variant="outline" onClick={() => openThread(ref)}>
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
  const openThread = useOpenThread();
  const managerRef = scopeThreadRef(props.task.manager.environmentId, props.task.manager.id);
  const manager = useThreadShell(managerRef) ?? props.task.manager;
  const count = props.task.workers.length;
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
      <TaskSpecCard key={props.task.key} managerRef={managerRef} task={props.task} />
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
          <WorkerCard key={worker.shell.id} worker={worker} />
        ))}
      </section>
    </div>
  );
}

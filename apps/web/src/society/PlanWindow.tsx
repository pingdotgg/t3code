/**
 * A to-do's plan side panel: its title and notes, the project it belongs to, its plan chat, and
 * the Start split action. Opening the panel creates the plan chat when the to-do has none; the
 * full chat still lives in its native T3 thread, one click away.
 */

import type { SocietyAgent, SocietyProject, Todo, TodoPatch } from "@t3tools/society/protocol";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon, MessageSquareIcon, PlayIcon, Undo2Icon, XIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { societyActions } from "./store";
import { Badge, Button, ScrollArea, Spinner, Textarea } from "./ui";

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface PlanWindowProps {
  readonly todo: Todo;
  readonly projects: readonly SocietyProject[];
  readonly planAgent: SocietyAgent | null;
  readonly workerAgent: SocietyAgent | null;
  readonly projectHue?: string | null | undefined;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: string) => void;
}

export function PlanWindow(props: PlanWindowProps) {
  const gt = useGT();
  const { todo, projects, planAgent, workerAgent, onOpenThread, onClose } = props;
  const notesId = useId();
  const projectId = useId();

  const [notes, setNotes] = useState(todo.body);
  const [savingNotes, setSavingNotes] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const needsPlan = todo.plan_agent_id === null && todo.state !== "done";
  const [ensuring, setEnsuring] = useState(needsPlan);
  const [ensureError, setEnsureError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the to-do's plan chat on the daemon when the panel opens
  useEffect(() => {
    if (!ensuring || !needsPlan) return;
    societyActions
      .ensureTodoPlan(todo.id)
      .then(() => setEnsuring(false))
      .catch((error: unknown) => {
        setEnsuring(false);
        setEnsureError(reason(error));
      });
  }, [ensuring, needsPlan, todo.id]);

  const projectName = todo.t3_project_id
    ? (projects.find((project) => project.t3_project_id === todo.t3_project_id)?.name ?? null)
    : null;
  const projectValue = todo.t3_project_id ?? (todo.no_project ? "none" : "");

  const retryEnsure = () => {
    setEnsureError(null);
    setEnsuring(true);
  };

  const saveNotes = () => {
    setSavingNotes(true);
    setActionError(null);
    societyActions
      .updateTodo(todo.id, { body: notes })
      .then(() => setSavingNotes(false))
      .catch((error: unknown) => {
        setSavingNotes(false);
        setActionError(reason(error));
      });
  };

  const changeProject = (value: string) => {
    setActionError(null);
    const patch: TodoPatch =
      value === "none"
        ? { project: null }
        : value === ""
          ? { undo_assign: true }
          : { project: value };
    societyActions.updateTodo(todo.id, patch).catch((error: unknown) => {
      setActionError(reason(error));
    });
  };

  const start = (via: "owner" | "direct") => {
    setStarting(true);
    setStartError(null);
    societyActions
      .startTodo(todo.id, { via })
      .then(() => setStarting(false))
      .catch((error: unknown) => {
        setStarting(false);
        setStartError(reason(error));
      });
  };

  const reopen = () => {
    setStarting(true);
    setStartError(null);
    societyActions
      .updateTodo(todo.id, { state: "open" })
      .then(() => setStarting(false))
      .catch((error: unknown) => {
        setStarting(false);
        setStartError(reason(error));
      });
  };

  return (
    <aside
      data-plan-window=""
      aria-label={gt`Plan`}
      className="fixed inset-y-0 end-0 z-40 flex w-full max-w-sm flex-col border-s border-border bg-card shadow-xl sm:static sm:z-auto sm:w-96 sm:max-w-none sm:shadow-none"
    >
      <header className="flex shrink-0 items-start gap-2 border-b border-border p-3">
        <div className="min-w-0 flex-1">
          <span className="text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
            <T>Plan</T>
          </span>
          <h2 className="break-words text-sm font-semibold leading-5 text-foreground">
            {todo.title || <T>Untitled to-do</T>}
          </h2>
          <span className="mt-0.5 flex items-center gap-1 text-3xs text-muted-foreground">
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ background: props.projectHue ?? undefined }}
            />
            <span className="truncate">{projectName ?? <T>No project</T>}</span>
          </span>
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon aria-hidden />
        </Button>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-3">
          <section className="flex flex-col gap-1.5">
            <h3 className="text-xs font-semibold text-foreground">
              <T>Plan chat</T>
            </h3>
            {planAgent ? (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-background p-2">
                <MessageSquareIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-3xs text-foreground">
                  {planAgent.address}
                </span>
                {planAgent.activity === "working" || planAgent.activity === "waiting" ? (
                  <Spinner size="xs" tone="muted" />
                ) : null}
                <Button
                  size="micro"
                  variant="outline"
                  onClick={() => onOpenThread(planAgent.t3_thread_id)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open chat</T>
                </Button>
              </div>
            ) : todo.state === "done" ? (
              <p className="text-3xs text-muted-foreground">
                <T>This to-do was finished without a plan chat.</T>
              </p>
            ) : ensureError ? (
              <div className="flex flex-col items-start gap-1.5">
                <p role="alert" className="text-3xs text-destructive">
                  {gt`Could not start the plan chat: ${{ error: ensureError }}`}
                </p>
                <Button size="micro" variant="outline" onClick={retryEnsure}>
                  <T>Retry</T>
                </Button>
              </div>
            ) : (
              <p className="flex items-center gap-1.5 text-3xs text-muted-foreground">
                <Spinner size="xs" tone="muted" />
                <T>Starting the plan chat</T>
              </p>
            )}
          </section>
          <section className="flex flex-col gap-1.5">
            <label htmlFor={notesId} className="text-xs font-semibold text-foreground">
              <T>Notes</T>
            </label>
            <Textarea
              id={notesId}
              value={notes}
              rows={5}
              placeholder={gt`What should this cover?`}
              aria-label={gt`Notes`}
              onChange={(event) => setNotes(event.target.value)}
            />
            <div className="flex items-center gap-1.5">
              {actionError ? (
                <span role="alert" className="min-w-0 flex-1 truncate text-3xs text-destructive">
                  {actionError}
                </span>
              ) : (
                <span className="flex-1" />
              )}
              <Button
                size="micro"
                variant="outline"
                disabled={savingNotes || notes === todo.body}
                onClick={saveNotes}
              >
                {savingNotes ? <Spinner size="xs" /> : null}
                <T>Save notes</T>
              </Button>
            </div>
          </section>
          <section className="flex flex-col gap-1.5">
            <label htmlFor={projectId} className="text-xs font-semibold text-foreground">
              <T>Project</T>
            </label>
            <select
              id={projectId}
              value={projectValue}
              onChange={(event) => changeProject(event.target.value)}
              className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <option value="">{gt`Unassigned (Master routes)`}</option>
              <option value="none">{gt`No project`}</option>
              {projects.map((project) => (
                <option key={project.t3_project_id} value={project.t3_project_id}>
                  {project.name}
                </option>
              ))}
            </select>
          </section>
        </div>
      </ScrollArea>
      <footer className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
        {startError ? (
          <p role="alert" className="text-3xs text-destructive">
            {startError}
          </p>
        ) : null}
        {todo.state === "open" ? (
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="default"
              className="min-w-0 flex-1"
              disabled={starting}
              onClick={() => start("owner")}
            >
              <PlayIcon aria-hidden />
              <T>Start via owner</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="min-w-0 flex-1"
              disabled={starting}
              onClick={() => start("direct")}
            >
              <T>Start directly in worktree</T>
            </Button>
          </div>
        ) : todo.state === "active" ? (
          <div className="flex items-center gap-2">
            <Badge variant="info" size="sm">
              <T>Started</T>
            </Badge>
            {workerAgent ? (
              <span className="min-w-0 flex-1 truncate font-mono text-3xs text-muted-foreground">
                {workerAgent.address}
              </span>
            ) : (
              <span className="flex-1" />
            )}
            {workerAgent ? (
              <Button
                size="micro"
                variant="outline"
                onClick={() => onOpenThread(workerAgent.t3_thread_id)}
              >
                <ExternalLinkIcon aria-hidden />
                <T>Open chat</T>
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Badge variant="success" size="sm">
              <T>Done</T>
            </Badge>
            <span className="flex-1" />
            <Button size="micro" variant="outline" disabled={starting} onClick={reopen}>
              <Undo2Icon aria-hidden />
              <T>Reopen</T>
            </Button>
          </div>
        )}
      </footer>
    </aside>
  );
}

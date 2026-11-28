import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { CalendarClockIcon, PencilIcon, PlayIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import {
  TeamScheduledTaskOwnerBadge,
  teamScheduledTaskActions,
} from "../team/TeamScheduledTaskControls";
import { scheduledTaskEnvironment } from "../team/scheduledTaskEnvironment";
import { Button } from "../ui/button";
import { confirmTeamDestructiveAction } from "../team/confirmTeamDestructiveAction";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ScheduledRelativeLabel } from "../settings/ScheduledTasksSettings";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

import { readEnvironmentScope } from "../../state/session";
import { useTeamEnvironmentState, useTeamStatesByEnvironment } from "../../state/team";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const STATUS_DOT_CLASS: Record<ScheduledTask["lastRunStatus"], string> = {
  never: "bg-muted-foreground/40",
  running: "bg-sky-500",
  succeeded: "bg-emerald-500",
  failed: "bg-destructive",
};

function taskScheduleLine(
  task: ScheduledTask,
  timestampFormat: TimestampFormat,
  timeZone: string | undefined,
  resolve: MessageResolver,
) {
  return (
    <>
      {scheduleLabel(task.schedule, timestampFormat, timeZone, task.nextRunAt, resolve)}
      {task.blockedByPolicy !== undefined ? (
        ` · ${task.blockedByPolicy}`
      ) : task.enabled && task.nextRunAt !== null ? (
        <>
          {" · "}
          <T>
            next <ScheduledRelativeLabel value={task.nextRunAt} />
          </T>
        </>
      ) : task.enabled ? (
        ""
      ) : (
        <>
          {" · "}
          <T context="automation state">paused</T>
        </>
      )}
    </>
  );
}

export function ThreadAutomationsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const localState = useTeamEnvironmentState(props.environmentId);
  const owner = scheduledTaskEnvironment(props.environmentId, useTeamStatesByEnvironment());
  const teamState = owner.teamState ?? localState;
  if (
    teamState.team !== null &&
    (teamState.currentMember === null || teamState.currentMember.status !== "active")
  ) {
    return null;
  }
  return <ThreadAutomationsPanelContent {...props} rpcEnvironmentId={owner.rpcEnvironmentId} />;
}

function ThreadAutomationsPanelContent(props: {
  readonly environmentId: EnvironmentId;
  readonly rpcEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const teamState = useTeamEnvironmentState(props.rpcEnvironmentId);
  const canOperate = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(props.rpcEnvironmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.rpcEnvironmentId, input: {} }),
    useMessages(),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread automation toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread automation run now",
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const boundTasks = (tasksQuery.data?.tasks ?? []).filter(
    (task) => task.threadId === props.threadId,
  );

  if (tasksQuery.error === null && boundTasks.length === 0) return null;

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const actionsFor = (task: ScheduledTask) =>
    teamScheduledTaskActions(teamState, props.environmentId, task, canOperate);
  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !(enabled ? actionsFor(task).manage : actionsFor(task).pause) ||
      !readEnvironmentScope(props.rpcEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await setTaskEnabled({
      environmentId: props.rpcEnvironmentId,
      input: { id: task.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not update automation"), squashAtomCommandFailure(result));
    }
  };

  const runNow = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !actionsFor(task).run ||
      !readEnvironmentScope(props.rpcEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await runTaskNow({
      environmentId: props.rpcEnvironmentId,
      input: { id: task.id },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not run automation"), squashAtomCommandFailure(result));
    }
  };

  const remove = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !actionsFor(task).delete ||
      !readEnvironmentScope(props.rpcEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    if (!(await confirmTeamDestructiveAction(gt('Delete "{title}"?', { title: task.title }))))
      return;
    setBusyTaskId(task.id);
    const result = await deleteTask({
      environmentId: props.rpcEnvironmentId,
      input: { id: task.id },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not update automation"), squashAtomCommandFailure(result));
    }
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-automations-heading"
      title={gt("Automations")}
      data-thread-automations-panel
      actions={
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt("Manage scheduled tasks")}
              onClick={() =>
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: { environmentId: props.environmentId },
                })
              }
            >
              <Settings2Icon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={
            <>
              <T>Manage scheduled tasks</T>
            </>
          }
        />
      }
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {boundTasks.map((task) => {
          const actions = actionsFor(task);
          const taskMutable = actions.manage;
          return (
            <li
              key={task.id}
              className={cn(
                "group flex items-center rounded-lg py-1.5",
                THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
              )}
            >
              <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                <span
                  className={cn(
                    "absolute -right-1 -top-1 size-1.5 rounded-full",
                    STATUS_DOT_CLASS[task.lastRunStatus],
                  )}
                  aria-hidden
                />
              </span>
              <SharedTooltipTrigger
                render={<div className="min-w-0 flex-1" />}
                label={
                  <>
                    <p className="font-medium">{task.title}</p>
                    <p className="text-muted-foreground">
                      {taskScheduleLine(task, timestampFormat, tasksQuery.data?.timeZone, m)}
                    </p>
                  </>
                }
                side="left"
              >
                <span className="block truncate text-sm font-medium text-foreground/80">
                  {task.title}
                </span>
                <TeamScheduledTaskOwnerBadge teamState={teamState} task={task} />
                <p className="truncate text-2xs text-muted-foreground">
                  {taskScheduleLine(task, timestampFormat, tasksQuery.data?.timeZone, m)}
                </p>
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={
                      taskMutable
                        ? gt("Edit {title}", { title: task.title })
                        : gt("View {title}", { title: task.title })
                    }
                    onClick={() =>
                      void navigate({
                        to: "/settings/scheduled-tasks",
                        search: { environmentId: props.environmentId, taskId: task.id },
                      })
                    }
                  >
                    <PencilIcon className="size-3.5" />
                  </ThreadDetailsControl>
                }
                label={taskMutable ? <T>Edit automation</T> : <T>View automation</T>}
              />
              {/* Webhook tasks need a request from their URL. */}
              {task.schedule.type === "webhook" ||
              (teamState.team !== null && !actions.run) ? null : (
                <SharedTooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Run {title} now", { title: task.title })}
                      disabled={
                        !taskMutable || busyTaskId !== null || task.lastRunStatus === "running"
                      }
                      onClick={() => void runNow(task)}
                    >
                      <PlayIcon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                  label={
                    <>
                      <T>Run now</T>
                    </>
                  }
                />
              )}
              {!taskMutable && actions.pause ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyTaskId !== null}
                  onClick={() => void toggleEnabled(task, false)}
                >
                  {gt("Pause")}
                </Button>
              ) : taskMutable || teamState.team === null ? (
                <Switch
                  checked={task.enabled}
                  disabled={!taskMutable || busyTaskId !== null}
                  aria-label={
                    task.enabled
                      ? gt("Pause {title}", { title: task.title })
                      : gt("Resume {title}", { title: task.title })
                  }
                  onCheckedChange={(enabled) => void toggleEnabled(task, enabled)}
                />
              ) : null}
              {teamState.team !== null && actions.delete ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busyTaskId !== null}
                  onClick={() => void remove(task)}
                >
                  {gt("Delete")}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {/* Kept last: the details card treats a section whose last child is empty as empty. */}
      {tasksQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          <T>
            Could not load automations: <Var>{tasksQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}

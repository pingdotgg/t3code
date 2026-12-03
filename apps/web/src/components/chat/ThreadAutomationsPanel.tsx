import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSqueezeList } from "./ThreadDetailsSqueezeList";
import { cn } from "../../lib/utils";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { m as resolveMessage } from "~/i18n/messages";
import { CalendarClockIcon, PlayIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { Switch } from "../ui/switch";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useClientSettings } from "../../hooks/useSettings";
import { ScheduledRelativeLabel } from "../settings/ScheduledTasksSettings";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

import { readEnvironmentScope } from "../../state/session";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "./threadDetailsPanelStyles";
import { StatusDot, type StatusDotTone } from "../ui/status-dot";

function reportFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, resolveMessage) ?? String(error),
    }),
  );
}

const STATUS_DOT_TONE: Record<ScheduledTask["lastRunStatus"], StatusDotTone> = {
  never: "neutral",
  running: "info",
  succeeded: "success",
  failed: "danger",
};

const taskRank = (task: ScheduledTask) =>
  task.lastRunStatus === "running" ? 0 : !task.enabled ? 3 : task.nextRunAt === null ? 2 : 1;

// Running first, then the next to fire, then paused, so a shortened list shows what acts next.
const byNextToAct = (left: ScheduledTask, right: ScheduledTask) =>
  taskRank(left) - taskRank(right) ||
  (taskRank(left) === 1 ? left.nextRunAt!.localeCompare(right.nextRunAt!) : 0);

export function ThreadAutomationsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canOperate = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread automation toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread automation run now",
  });
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const boundTasks = (tasksQuery.data?.tasks ?? [])
    .filter((task) => task.threadId === props.threadId)
    .toSorted(byNextToAct);

  if (boundTasks.length === 0 && tasksQuery.error === null) return null;

  const nextRun = boundTasks
    .filter((task) => task.enabled && task.nextRunAt !== null)
    .map((task) => task.nextRunAt!)
    .sort()[0];

  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not update automation`, squashAtomCommandFailure(result));
    }
  };

  const runNow = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await runTaskNow({
      environmentId: props.environmentId,
      input: { id: task.id },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not run automation`, squashAtomCommandFailure(result));
    }
  };

  return (
    <ThreadDetailsSection
      title={gt`Automations`}
      summary={
        boundTasks.length ? (
          nextRun ? (
            <T>
              <Var>{boundTasks.length}</Var>, next <ScheduledRelativeLabel value={nextRun} />
            </T>
          ) : (
            boundTasks.length
          )
        ) : undefined
      }
      action={
        <ThreadDetailsControl
          part="icon"
          aria-label={gt`Manage scheduled tasks`}
          onClick={() =>
            void navigate({
              to: "/settings/scheduled-tasks",
              search: { environmentId: props.environmentId },
            })
          }
        >
          <Settings2Icon />
        </ThreadDetailsControl>
      }
      squeeze={{
        id: "automations",
        active: boundTasks.some((task) => task.lastRunStatus === "running"),
      }}
      data-thread-automations-panel
    >
      <ThreadDetailsSqueezeList
        id="automations"
        threadKey={`${props.environmentId}:${props.threadId}`}
        active={boundTasks.some((task) => task.lastRunStatus === "running")}
        rows={boundTasks.map((task) => (
          <div key={task.id} className={`${THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS} min-h-9`}>
            <ThreadDetailsControl
              className="min-w-0 flex-1"
              multiline
              aria-label={gt`Edit ${{ title: task.title }}`}
              onClick={() =>
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: { environmentId: props.environmentId, taskId: task.id },
                })
              }
            >
              <span className="relative shrink-0">
                <CalendarClockIcon className="size-4 text-muted-foreground" />
                {task.enabled ? (
                  <span className="absolute -right-0.5 -top-0.5">
                    <StatusDot tone={STATUS_DOT_TONE[task.lastRunStatus]} />
                  </span>
                ) : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-label leading-4">{task.title}</span>
                <span className="truncate text-caption leading-4 text-muted-foreground">
                  {task.blockedByPolicy ??
                    (!task.enabled
                      ? gt({ context: "automation state" })`Paused`
                      : task.lastRunStatus === "running"
                        ? gt({ context: "automation state" })`Running`
                        : scheduleLabel(
                            task.schedule,
                            timestampFormat,
                            tasksQuery.data?.timeZone,
                            task.nextRunAt,
                            m,
                          ))}
                </span>
              </span>
            </ThreadDetailsControl>
            {task.schedule.type !== "webhook" ? (
              <ThreadDetailsControl
                part="icon"
                aria-label={gt`Run ${{ title: task.title }} now`}
                disabled={!canOperate || busyTaskId !== null || task.lastRunStatus === "running"}
                onClick={() => void runNow(task)}
              >
                <PlayIcon />
              </ThreadDetailsControl>
            ) : null}
            <Switch
              size="sm"
              checked={task.enabled}
              disabled={!canOperate || busyTaskId !== null}
              aria-label={
                task.enabled
                  ? gt`Pause ${{ title: task.title }}`
                  : gt`Resume ${{ title: task.title }}`
              }
              onCheckedChange={(enabled) => void toggleEnabled(task, enabled)}
            />
          </div>
        ))}
        renderRows={(rows, _part, shortened) => (
          // Shortened, its clip shows the top rows; a scroll would bring hidden ones under it.
          <div
            className={cn(
              "max-h-[13.5rem] overflow-x-hidden",
              shortened ? "overflow-y-hidden" : "overflow-y-auto",
            )}
          >
            {rows}
          </div>
        )}
      />
      {tasksQuery.error !== null ? (
        <p className="px-2 py-1 text-caption text-error-foreground">
          <T>
            Could not load automations: <Var>{tasksQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}

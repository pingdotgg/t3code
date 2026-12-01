import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ScheduledTask,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { ClockIcon, WebhookIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../chat/threadDetailsPanelStyles";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";

function RoutineRow(props: { threadRef: ScopedThreadRef; task: ScheduledTask }) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environmentId } = props.threadRef;
  const { task } = props;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "bot routine enabled",
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, { label: "bot routine run" });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "bot routine delete",
  });
  const act = async (action: "toggle" | "run" | "delete") => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (action === "delete") {
      const message = `${gt('Delete "{title}"?', { title: task.title })}\n${gt("This cannot be undone.")}`;
      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      if (!confirmed) return;
    }
    setBusy(true);
    const result =
      action === "toggle"
        ? await toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : action === "run"
          ? await run({ environmentId, input: { id: task.id } })
          : await remove({ environmentId, input: { id: task.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not update scheduled task"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  const Icon = task.schedule.type === "webhook" ? WebhookIcon : ClockIcon;
  const when = scheduleLabel(
    task.schedule,
    timestampFormat,
    undefined,
    task.nextRunAt,
    messages,
    locale,
  );
  return (
    <li>
      <Menu>
        <MenuTrigger
          disabled={!canOperate || busy}
          render={<ThreadDetailsControl multiline />}
          aria-label={gt("{title}, {schedule}", { title: task.title, schedule: when })}
        >
          <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                "truncate text-sm font-medium leading-4 text-foreground/85",
                !task.enabled && "text-muted-foreground",
              )}
            >
              {task.title}
            </span>
            <span className="truncate text-2xs font-normal leading-4 text-muted-foreground">
              {task.enabled ? when : gt("Paused")}
            </span>
          </span>
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => void act("toggle")}>
            {task.enabled ? gt("Pause") : gt("Resume")}
          </MenuItem>
          {task.schedule.type === "webhook" ? null : (
            <MenuItem onClick={() => void act("run")}>{gt("Run now")}</MenuItem>
          )}
          <MenuItem variant="destructive" onClick={() => void act("delete")}>
            {gt("Delete")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}

/** What wakes this Bot on its own: scheduled tasks that post into its chat. */
export function useBotRoutines(threadRef: ScopedThreadRef): ReadonlyArray<ScheduledTask> {
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: threadRef.environmentId, input: {} }),
  ).data?.tasks;
  return tasks?.filter((task) => task.threadId === threadRef.threadId) ?? [];
}

export function BotRoutines(props: {
  threadRef: ScopedThreadRef;
  routines: ReadonlyArray<ScheduledTask>;
}) {
  const gt = useGT();
  return (
    <ul aria-label={gt("Routines")} className="m-0 list-none p-0">
      {props.routines.map((task) => (
        <RoutineRow key={task.id} threadRef={props.threadRef} task={task} />
      ))}
    </ul>
  );
}

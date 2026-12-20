import { getMessages, useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  displayedScheduledTaskEnabled,
  type RequestedScheduledTaskEnabled,
} from "./scheduledTaskPresentation";

export type ScheduledTaskAction = "run" | "toggle" | "delete";

/** Run, pause or resume, and delete for one environment's tasks, one action at a time. */
export function useScheduledTaskActions(environmentId: EnvironmentId) {
  const gt = useGT();
  const permitted = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  const [busyTaskId, setBusyTaskId] = useState<ScheduledTaskId | null>(null);
  const [requested, setRequested] = useState<
    ReadonlyMap<ScheduledTaskId, RequestedScheduledTaskEnabled>
  >(() => new Map());

  const isEnabled = (task: ScheduledTask) =>
    displayedScheduledTaskEnabled(task, requested.get(task.id));
  const act = async (task: ScheduledTask, action: ScheduledTaskAction) => {
    if (busyTaskId !== null || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    setBusyTaskId(task.id);
    const enabled = !isEnabled(task);
    if (action === "toggle")
      setRequested((current) => new Map(current).set(task.id, { enabled, since: task.updatedAt }));
    const result =
      action === "run"
        ? await runNow({ environmentId, input: { id: task.id } })
        : action === "toggle"
          ? await setEnabled({ environmentId, input: { id: task.id, enabled } })
          : await remove({ environmentId, input: { id: task.id } });
    setBusyTaskId(null);
    if (result._tag === "Failure" && action === "toggle")
      setRequested((current) => {
        const next = new Map(current);
        next.delete(task.id);
        return next;
      });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const resolveMessage = await getMessages();
      Dialog.alert(
        action === "run"
          ? gt`Could not run task`
          : action === "toggle"
            ? gt`Could not update task`
            : gt`Could not delete task`,
        atomCommandFailureMessage(result, resolveMessage),
      );
    }
  };
  return { canOperate: permitted && busyTaskId === null, isEnabled, act };
}

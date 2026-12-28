import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask, TandemTaskStatus } from "@t3tools/contracts/desktopControl";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";

import { tandemTasksList, tandemTasksUpdate } from "../../../state/tandemTasks";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const isWaiting = (task: TandemTask) =>
  task.status === "waiting-on-user" || task.status === "waiting-on-thread";

/** Waiting tasks first, each longest-untouched first. */
const sortTasks = (tasks: ReadonlyArray<TandemTask>) =>
  [...tasks].sort(
    (left, right) =>
      Number(isWaiting(right)) - Number(isWaiting(left)) ||
      left.updatedAt.localeCompare(right.updatedAt),
  );

/** One Mac's unfinished Tandem tasks. Ones marked done stay until the next load, to reopen. */
export function TandemOpenTasksSection({
  environmentId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(tandemTasksUpdate.permissionAtom(environmentId));
  const list = useAtomCommand(tandemTasksList);
  const update = useAtomCommand(tandemTasksUpdate);
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask> | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const statusLabels: Record<TandemTaskStatus, string> = {
    "waiting-on-user": gt`Waiting on you`,
    "waiting-on-thread": gt`Waiting on a thread`,
    open: gt({ context: "task status" })`Open`,
    blocked: gt`Blocked`,
    done: gt`Done`,
  };

  const fetchTasks = () => list({ environmentId, input: {} });
  const showTasks = (result: Awaited<ReturnType<typeof fetchTasks>>) => {
    setLoading(false);
    setFailed(result._tag !== "Success");
    if (result._tag === "Success") setTasks(sortTasks(result.value.tasks));
  };
  const load = () => fetchTasks().then(showTasks);
  const refresh = () => {
    setLoading(true);
    void load();
  };
  const toggle = async (task: TandemTask) => {
    const result = await update({
      environmentId,
      input: { id: task.id, status: task.status === "done" ? "open" : "done" },
    });
    setFailed(result._tag !== "Success");
    const updated = result._tag === "Success" ? result.value.task : undefined;
    if (updated === undefined) return;
    setTasks(
      (current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? null,
    );
  };

  const fetchOnOpen = useEffectEvent(fetchTasks);
  const showOnOpen = useEffectEvent(showTasks);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches this Mac's tasks from its server when the section opens
  useEffect(() => {
    void fetchOnOpen().then((result) => showOnOpen(result));
  }, []);

  const footer = failed
    ? gt`Couldn't reach the task ledger.`
    : tasks?.length === 0
      ? gt`No open tasks.`
      : gt`Tap a task to mark it done.`;

  return (
    <SettingsSection title={title} footer={footer}>
      {tasks?.map((task) => (
        <SettingsRow
          key={task.id}
          icon={task.status === "done" ? "checkmark.circle" : "circle"}
          label={task.title}
          value={statusLabels[task.status]}
          valuePosition="below"
          disabled={!canWrite}
          onPress={() => void toggle(task)}
        />
      ))}
      <SettingsRow
        icon="arrow.clockwise"
        label={gt`Refresh`}
        disabled={loading}
        onPress={refresh}
      />
    </SettingsSection>
  );
}

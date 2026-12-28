import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask, TandemTaskStatus } from "@t3tools/contracts/desktopControl";
import { msg, type Msg } from "gt-i18n";
import { useEffect, useEffectEvent, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { tandemTasksList, tandemTasksUpdate } from "../../state/tandemTasks.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, Note } from "./controls.tsx";

const STATUS_LABELS: Record<TandemTaskStatus, string | Msg> = {
  "waiting-on-user": msg("Waiting on you"),
  "waiting-on-thread": msg("Waiting on a thread"),
  open: msg({ context: "task status" })`Open`,
  blocked: msg("Blocked"),
  done: msg("Done"),
};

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
export function TandemOpenTasksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const canWrite = useAtomValue(tandemTasksUpdate.permissionAtom(environmentId));
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask> | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);

  const fetchTasks = () =>
    runAtomCommand(appAtomRegistry, tandemTasksList, { environmentId, input: {} });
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
    const result = await runAtomCommand(appAtomRegistry, tandemTasksUpdate, {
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
  useEffect(() => {
    void fetchOnOpen().then((result) => showOnOpen(result));
  }, []);

  return (
    <GroupedSection
      title={m(msg`Open tasks on ${{ machine: props.label }}`)}
      footer={m(msg("Tap a task to mark it done."))}
    >
      {failed ? (
        <Note key="failed" tone="danger">
          {m(msg("Couldn't reach the task ledger."))}
        </Note>
      ) : null}
      {tasks?.length === 0 ? <Note key="empty">{m(msg("No open tasks."))}</Note> : null}
      {tasks?.map((task) => (
        <ActionRow
          key={task.id}
          icon={task.status === "done" ? "checkmark.circle" : "circle"}
          title={task.title}
          line={m(STATUS_LABELS[task.status]) ?? undefined}
          disabled={!canWrite}
          onPress={() => void toggle(task)}
        />
      ))}
      <ActionRow
        key="refresh"
        icon="arrow.clockwise"
        title={m(msg("Refresh"))}
        busy={loading}
        onPress={refresh}
      />
    </GroupedSection>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  tandemTaskMenu,
  tandemTaskMenuTarget,
  tandemTasksForThread,
} from "@t3tools/client-runtime/tandem-tasks";
import type { TandemTask } from "@t3tools/contracts/desktopControl";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useThreadShells } from "../../state/entities";
import { tandemTasksList } from "../../state/tandemTasks";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/** Tandem's open tasks, on the thread its pill talks to; nothing on any other thread. */
export function ThreadTandemTasksRow({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const { environmentId, id: threadId } = thread;
  const canRead = useAtomValue(tandemTasksList.permissionAtom(environmentId));
  const list = useAtomCommand(tandemTasksList, { reportFailure: false });
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask>>([]);
  const run = thread.latestRun ? `${thread.latestRun.runId}:${thread.latestRun.status}` : null;
  const load = useEffectEvent(() => list({ environmentId, input: {} }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches from the server: the pill's agent changes its tasks during its turns, so each run's start and end reloads them
  useEffect(() => {
    if (!canRead || run === null) return;
    let current = true;
    void load().then((result) => {
      if (current && result._tag === "Success") {
        setTasks(tandemTasksForThread(result.value, threadId));
      }
    });
    return () => {
      current = false;
    };
  }, [canRead, run, threadId]);
  return tasks.length === 0 ? null : <TasksMenu thread={thread} tasks={tasks} />;
}

function TasksMenu(props: {
  readonly thread: EnvironmentThreadShell;
  readonly tasks: ReadonlyArray<TandemTask>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = props.thread;
  const shells = useThreadShells();
  const openThread = useOpenLinkedThread();
  const openPullRequest = useOpenPullRequest({ context: { environmentId, projectId } });
  const label = gt`Tandem tasks: ${{ count: props.tasks.length }} open`;
  const actions = tandemTaskMenu(props.tasks, {
    m,
    threadTitle: (threadId) =>
      shells.find((shell) => shell.environmentId === environmentId && shell.id === threadId)?.title,
  }).map(({ children, ...task }) => ({
    ...task,
    ...(children.length === 0 ? {} : { subactions: children }),
  }));
  return (
    <View className="flex-row bg-thread-canvas py-2 pl-4">
      <Menu
        title={gt`Tandem tasks`}
        actions={actions}
        onPressAction={({ nativeEvent }) => {
          const target = tandemTaskMenuTarget(nativeEvent.event);
          if (target?.type === "thread") openThread({ environmentId, threadId: target.value });
          else if (target?.type === "pr") openPullRequest(target.value);
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          hitSlop={8}
          className="flex-row items-center gap-1.5 active:opacity-70"
        >
          <SymbolView
            name="checkmark.circle"
            size={13}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text className="text-xs text-foreground-muted">{label}</Text>
        </Pressable>
      </Menu>
    </View>
  );
}

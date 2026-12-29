import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasTandemTasks,
  tandemTaskMenu,
  tandemTaskMenuTarget,
  tandemTasksForThread,
} from "@t3tools/client-runtime/tandem-tasks";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemTask } from "@t3tools/contracts/desktopControl";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useSplitRole } from "../../navigation/splitView.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { tandemTasksList } from "../../state/tandemTasks.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { openPullRequestReference } from "../pull-requests/pullRequestListActions.ts";

/** apps/mobile's ThreadTandemTasksRow: the open tasks, on the thread Tandem's pill talks to. */
export function ThreadTandemTasksRow({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { environmentId, id: threadId } = thread;
  const offered = useAtomValue(serverEnvironment.configValueAtom(environmentId), hasTandemTasks);
  const canRead = useAtomValue(tandemTasksList.permissionAtom(environmentId));
  const [tasks, setTasks] = useState<ReadonlyArray<TandemTask>>([]);
  const run = thread.latestRun ? `${thread.latestRun.runId}:${thread.latestRun.status}` : null;
  useEffect(() => {
    if (!offered || !canRead || run === null) return;
    let current = true;
    void runAtomCommand(
      appAtomRegistry,
      tandemTasksList,
      { environmentId, input: {} },
      { reportFailure: false },
    ).then((result) => {
      if (current && result._tag === "Success") {
        setTasks(tandemTasksForThread(result.value, threadId));
      }
    });
    return () => {
      current = false;
    };
  }, [offered, canRead, environmentId, run, threadId]);
  if (!offered || tasks.length === 0) return null;

  const titleOf = (id: string) =>
    appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId: ThreadId.make(id) }),
    )?.title;
  const choose = async () => {
    const menu = tandemTaskMenu(tasks, { m, threadTitle: titleOf });
    const options = (entries: ReadonlyArray<{ readonly title: string }>) =>
      entries.map(({ title }) => ({ title, selected: false }));
    const task = menu[await chooseOption(m(msg("Tandem tasks")), options(menu))];
    if (task === undefined || task.children.length === 0) return;
    const link = task.children[await chooseOption(task.title, options(task.children))];
    const target = link === undefined ? null : tandemTaskMenuTarget(link.id);
    if (target?.type === "thread") {
      navigation.push("Thread", {
        environmentId,
        threadId: ThreadId.make(target.value),
        title: titleOf(target.value) ?? "",
        subtitle: "",
      });
    } else if (
      target?.type === "pr" &&
      !openPullRequestReference(navigation, target.value, splitRole)
    ) {
      openUrl(target.value);
    }
  };

  return (
    <Pressable
      onPress={() => void choose()}
      layout={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}
    >
      <Icon name="checkmark.circle" size={12} color={theme.muted} />
      <Text fontSize={12} color={theme.muted}>
        {m(msg`Tandem tasks: ${{ count: tasks.length }} open`)}
      </Text>
    </Pressable>
  );
}

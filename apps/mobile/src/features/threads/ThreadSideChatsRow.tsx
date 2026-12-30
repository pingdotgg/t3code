import { openAsThreadBlocker } from "@t3tools/client-runtime/side-thread";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useThreadListActions } from "../home/useThreadListActions";
import { useForkFromRun } from "./useForkFromRun";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/**
 * The thread's side chats. Each opens as a normal thread, so its approvals and questions can be
 * answered from the phone; a long press opens one as a thread of its own or deletes it.
 */
export function ThreadSideChatsRow(props: {
  readonly parent: EnvironmentThreadShell;
  readonly canOperateThread: boolean;
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly onClose?: () => void;
}) {
  const { sideChats } = props;
  const openLinkedThread = useOpenLinkedThread();
  const { confirmDeleteThread } = useThreadListActions();
  const { fork, busy } = useForkFromRun(props.parent.environmentId, props.parent.title);
  const gt = useGT();
  const m = useMessages();
  const openAsThread = (sideChat: EnvironmentThreadShell) => {
    if (!sideChat.latestRun || openAsThreadBlocker(sideChat) !== null) return;
    fork({
      sourceThreadId: sideChat.id,
      runId: sideChat.latestRun.runId,
      title: sideChat.title,
    });
  };
  if (sideChats.length === 0) return null;
  return (
    <View
      className={cn(
        "flex-row items-center gap-2 bg-thread-canvas",
        props.onClose ? "pl-1" : "py-2 pl-4",
      )}
    >
      {props.onClose ? (
        <Pressable
          accessibilityLabel={gt`Close`}
          accessibilityRole="button"
          className="size-10 items-center justify-center active:opacity-70"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      ) : null}
      <SymbolView
        name="bubble.left.and.bubble.right"
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="text-xs text-foreground-muted">
        <T>Side chats</T>
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
        <View className="flex-row gap-1 pr-4">
          {sideChats.map((sideChat) => {
            const needs = resolveThreadRequest(sideChat);
            const blocker = openAsThreadBlocker(sideChat);
            const canOpenAsThread = props.canOperateThread && blocker === null && !busy;
            return (
              <Menu
                key={sideChat.id}
                shouldOpenOnLongPress
                title={sideChat.title}
                actions={[
                  ...(props.canOperateThread
                    ? [
                        {
                          id: "open-as-thread",
                          title: gt`Open as thread`,
                          subtitle: blocker === null ? undefined : m(blocker),
                          image: "arrow.triangle.branch",
                          attributes: { disabled: !canOpenAsThread },
                        },
                      ]
                    : []),
                  {
                    id: "delete",
                    title: gt`Delete side chat`,
                    image: "trash",
                    attributes: { destructive: true },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "open-as-thread") openAsThread(sideChat);
                  if (nativeEvent.event === "delete") confirmDeleteThread(sideChat);
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    needs === null
                      ? gt`Open side chat ${{ title: sideChat.title }}`
                      : needs === "approval"
                        ? gt`Open side chat ${{ title: sideChat.title }}, needs approval`
                        : gt`Open side chat ${{ title: sideChat.title }}, needs input`
                  }
                  className="max-w-48 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
                  accessibilityActions={[
                    ...(canOpenAsThread
                      ? [{ name: "open-as-thread", label: gt`Open as thread` }]
                      : []),
                    { name: "delete", label: gt`Delete side chat` },
                  ]}
                  onAccessibilityAction={(event) => {
                    if (event.nativeEvent.actionName === "open-as-thread") openAsThread(sideChat);
                    if (event.nativeEvent.actionName === "delete") confirmDeleteThread(sideChat);
                  }}
                  onPress={() => {
                    props.onClose?.();
                    openLinkedThread({
                      environmentId: sideChat.environmentId,
                      threadId: sideChat.id,
                    });
                  }}
                >
                  {needs === null ? null : (
                    <View
                      className={cn(
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        needs === "approval"
                          ? "bg-warning-foreground"
                          : "bg-adaptive-indigo-600-300",
                      )}
                    />
                  )}
                  <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                    {sideChat.title}
                  </Text>
                </Pressable>
              </Menu>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

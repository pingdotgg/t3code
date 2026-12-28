import { openAsThreadBlocker } from "@t3tools/client-runtime/side-thread";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmDeleteThread } from "../home/threadListActions.ts";
import { useForkFromRun } from "./ForkButton.tsx";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";

/**
 * apps/mobile's ThreadSideChatsRow: the parent thread's side chats. Each opens as a normal thread
 * so its approvals and questions can be answered; a long press opens one as a thread of its own or
 * deletes it.
 */
export function ThreadSideChatsRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const { fork, busy } = useForkFromRun(props.threadRef);
  const { sideChats } = props;
  const openAsThread = (sideChat: EnvironmentThreadShell) => {
    if (!sideChat.latestRun || openAsThreadBlocker(sideChat) !== null) return;
    void fork({
      sourceThreadId: sideChat.id,
      runId: sideChat.latestRun.runId,
      title: sideChat.title,
    });
  };
  if (sideChats.length === 0) return null;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: 4,
        paddingBottom: 4,
        paddingLeft: 4,
      }}
    >
      <Icon name="bubble.left.and.bubble.right" size={12} color={theme.muted} />
      <Text fontSize={12} color={theme.muted}>
        {m(msg("Side chats"))}
      </Text>
      <ScrollView
        showsHorizontalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        layout={{ flex: 1, flexDirection: "row", height: 28 }}
      >
        <ScrollViewContent
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingRight: 12,
          }}
        >
          {sideChats.map((sideChat) => {
            const needs = resolveThreadRequest(sideChat);
            const blocker = openAsThreadBlocker(sideChat);
            return (
              <ContextMenu
                key={sideChat.id}
                items={[
                  ...(props.canOperate
                    ? [
                        {
                          id: "open-as-thread",
                          title: m(msg("Open as thread")),
                          subtitle: blocker === null ? "" : m(blocker),
                          systemImage: "arrow.triangle.branch",
                          disabled: blocker !== null || busy,
                        },
                      ]
                    : []),
                  {
                    id: "delete",
                    title: m(msg("Delete side chat")),
                    systemImage: "trash",
                    destructive: true,
                  },
                ]}
                onSelect={(id) => {
                  if (id === "open-as-thread") openAsThread(sideChat);
                  if (id === "delete") void confirmDeleteThread(sideChat);
                }}
              >
                <Pressable
                  onPress={() => {
                    props.onClose?.();
                    if (openInspectorPreview !== null) {
                      openInspectorPreview({
                        type: "thread",
                        environmentId: sideChat.environmentId,
                        threadId: sideChat.id,
                        title: sideChat.title,
                      });
                      return;
                    }
                    navigation.push("Thread", {
                      environmentId: sideChat.environmentId,
                      threadId: sideChat.id,
                      title: sideChat.title,
                      subtitle: "",
                    });
                  }}
                  layout={{
                    maxWidth: 192,
                    height: 26,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 10,
                    paddingRight: 10,
                  }}
                  style={{ background: theme.subtle, cornerRadius: 13 }}
                >
                  {needs === null ? null : (
                    <View
                      layout={{ width: 6, height: 6 }}
                      style={{
                        background: needs === "approval" ? theme.warningForeground : theme.input,
                        cornerRadius: 3,
                      }}
                    />
                  )}
                  <Text
                    fontSize={12}
                    color={theme.foreground}
                    numberOfLines={1}
                    iosRenderer="label"
                    layout={{ flexShrink: 1 }}
                  >
                    {sideChat.title}
                  </Text>
                </Pressable>
              </ContextMenu>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t2code/contracts";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmDeleteThread } from "../home/threadListActions.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";

/**
 * apps/mobile's ThreadSideChatsRow: the parent thread's side chats. Each opens as a normal thread
 * so its approvals and questions can be answered; a long press deletes one.
 */
export function ThreadSideChatsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const ref = useMemo(
    () => ({ environmentId: props.environmentId, threadId: props.threadId }),
    [props.environmentId, props.threadId],
  );
  const sideChats = useAtomValue(environmentThreadShells.sideChatsAtom(ref));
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
            const needs =
              sideChat.hasPendingApprovals || sideChat.pendingSubagentRequest === "approval"
                ? "approval"
                : sideChat.hasPendingUserInput || sideChat.pendingSubagentRequest
                  ? "input"
                  : null;
            return (
              <ContextMenu
                key={sideChat.id}
                items={[
                  {
                    id: "delete",
                    title: m(msg("Delete side chat")),
                    systemImage: "trash",
                    destructive: true,
                  },
                ]}
                onSelect={(id) => {
                  if (id === "delete") void confirmDeleteThread(sideChat);
                }}
              >
                <Pressable
                  onPress={() => {
                    if (openInspectorPreview !== null) {
                      openInspectorPreview({
                        type: "thread",
                        environmentId: props.environmentId,
                        threadId: sideChat.id,
                        title: sideChat.title,
                      });
                      return;
                    }
                    navigation.push("Thread", {
                      environmentId: props.environmentId,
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

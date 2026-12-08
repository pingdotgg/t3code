import type { ThreadId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmDeleteThread } from "../home/threadListActions.ts";

export function ThreadSideChatsSection(props: {
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { sideChats } = props;
  if (sideChats.length === 0) return null;
  return (
    <View layout={{ paddingTop: 16 }}>
      <Text fontSize={12} color={theme.muted}>
        {m(msg("Side chats"))}
      </Text>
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
              onPress={() => props.onOpen(sideChat.id, sideChat.title)}
              layout={{
                height: 44,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
              }}
            >
              <Icon name="bubble.left.and.bubble.right" size={14} color={theme.muted} />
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
                fontSize={14}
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
    </View>
  );
}

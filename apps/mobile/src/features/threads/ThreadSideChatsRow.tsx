import type { ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import type { useSideChats } from "../../state/entities";
import { useThreadListActions } from "../home/useThreadListActions";

export function ThreadSideChatsSection(props: {
  readonly sideChats: ReturnType<typeof useSideChats>;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const { sideChats } = props;
  const { confirmDeleteThread } = useThreadListActions();
  const gt = useGT();
  if (sideChats.length === 0) return null;
  return (
    <View className="pt-4">
      <Text accessibilityRole="header" className="text-xs text-foreground-muted">
        <T>Side chats</T>
      </Text>
      {sideChats.map((sideChat) => {
        const needs =
          sideChat.hasPendingApprovals || sideChat.pendingSubagentRequest === "approval"
            ? "approval"
            : sideChat.hasPendingUserInput || sideChat.pendingSubagentRequest
              ? "input"
              : null;
        return (
          <Menu
            key={sideChat.id}
            shouldOpenOnLongPress
            title={sideChat.title}
            actions={[
              {
                id: "delete",
                title: gt`Delete side chat`,
                image: "trash",
                attributes: { destructive: true },
              },
            ]}
            onPressAction={({ nativeEvent }) => {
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
              className="min-h-11 flex-row items-center gap-2.5 border-b border-border active:opacity-70"
              accessibilityActions={[{ name: "delete", label: gt`Delete side chat` }]}
              onAccessibilityAction={(event) => {
                if (event.nativeEvent.actionName === "delete") confirmDeleteThread(sideChat);
              }}
              onPress={() => props.onOpen(sideChat.id, sideChat.title)}
            >
              <SymbolView
                name="bubble.left.and.bubble.right"
                size={14}
                tintColorClassName="accent-foreground-muted"
              />
              {needs === null ? null : (
                <View
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    needs === "approval" ? "bg-warning-foreground" : "bg-adaptive-indigo-600-300",
                  )}
                />
              )}
              <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                {sideChat.title}
              </Text>
            </Pressable>
          </Menu>
        );
      })}
    </View>
  );
}

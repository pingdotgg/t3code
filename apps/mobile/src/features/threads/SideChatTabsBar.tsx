import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useSideChats } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { useThreadListActions } from "../home/useThreadListActions";

export interface SideChatTabsConfig {
  readonly parentEnvironmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly activeSideChatId: ThreadId;
  readonly onSelectSideChat: (threadId: ThreadId) => void;
  readonly onActiveDeleted: (nextSideChatId: ThreadId | null) => void;
}

/**
 * Scrollable tab bar at the top of the Side Chat inspector pane: lets the user switch between
 * multiple side chats of the same parent thread and close/delete individual ones.
 */
export function SideChatTabsBar(props: SideChatTabsConfig) {
  const {
    parentEnvironmentId,
    parentThreadId,
    activeSideChatId,
    onSelectSideChat,
    onActiveDeleted,
  } = props;
  const gt = useGT();
  const sideChats = useSideChats({
    environmentId: parentEnvironmentId,
    threadId: parentThreadId,
  });
  const { confirmDeleteThread } = useThreadListActions();

  // Remember the active side chat's neighbour so deleting it (here or via long-press) activates
  // the neighbouring tab instead of leaving the inspector on a deleted thread.
  const sawActiveRef = useRef(false);
  const lastNeighbourRef = useRef<ThreadId | null>(null);
  const activeIndex = sideChats.findIndex((sideChat) => sideChat.id === activeSideChatId);
  const handleActiveMissing = useEffectEvent((nextId: ThreadId | null) => {
    onActiveDeleted(nextId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates the neighbouring side chat or closes the inspector when the active side chat is deleted from server state
  useEffect(() => {
    if (activeIndex >= 0) {
      sawActiveRef.current = true;
      const nextTab = sideChats[activeIndex + 1] ?? sideChats[activeIndex - 1] ?? null;
      lastNeighbourRef.current = nextTab?.id ?? null;
      return;
    }
    if (sawActiveRef.current) {
      sawActiveRef.current = false;
      const fallback = lastNeighbourRef.current ?? sideChats[0]?.id ?? null;
      handleActiveMissing(
        fallback !== null && sideChats.some((sideChat) => sideChat.id === fallback)
          ? fallback
          : (sideChats[0]?.id ?? null),
      );
    }
  }, [activeIndex, sideChats]);

  if (sideChats.length === 0) return null;

  const canOperate = readEnvironmentScope(parentEnvironmentId, AuthOrchestrationOperateScope);

  const handleCloseTab = (sideChat: (typeof sideChats)[number], index: number) => {
    const remaining = sideChats.filter((candidate) => candidate.id !== sideChat.id);
    const neighbour = remaining[index] ?? remaining[index - 1] ?? null;
    const ref = scopeThreadRef(parentEnvironmentId, sideChat.id);
    const draft = getComposerDraftSnapshot(scopedThreadKey(ref.environmentId, ref.threadId));
    const isUnused =
      sideChat.latestUserMessageAt === null &&
      draft.text.trim().length === 0 &&
      draft.attachments.length === 0;

    if (isUnused && canOperate) {
      if (sideChat.id === activeSideChatId) {
        onActiveDeleted(neighbour?.id ?? null);
      }
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.delete,
        {
          environmentId: parentEnvironmentId,
          input: { threadId: sideChat.id, onlyIfUnused: true },
        },
        { label: "side chat close tab", reportFailure: false },
      );
      return;
    }

    confirmDeleteThread(sideChat);
  };

  return (
    <View
      className={cn(
        "border-b border-border py-1.5",
        Platform.OS === "android" ? "bg-header" : "bg-screen",
      )}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="flex-row items-center gap-1.5 px-3"
      >
        {sideChats.map((sideChat, index) => {
          const active = sideChat.id === activeSideChatId;
          const needs =
            sideChat.hasPendingApprovals || sideChat.pendingSubagentRequest === "approval"
              ? "approval"
              : sideChat.hasPendingUserInput || sideChat.pendingSubagentRequest
                ? "input"
                : null;
          return (
            <View
              key={sideChat.id}
              className={cn(
                "flex-row items-center rounded-full border pl-2.5 pr-1",
                active ? "border-border bg-subtle" : "border-transparent bg-transparent",
              )}
            >
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={gt("Switch to side chat {title}", { title: sideChat.title })}
                className="max-w-36 flex-row items-center gap-1.5 py-1 pr-1"
                onPress={() => {
                  if (!active) onSelectSideChat(sideChat.id);
                }}
              >
                {needs === null ? null : (
                  <View
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      needs === "approval" ? "bg-warning-foreground" : "bg-adaptive-indigo-600-300",
                    )}
                  />
                )}
                <Text
                  className={cn(
                    "shrink text-xs",
                    active ? "font-medium text-foreground" : "text-foreground-muted",
                  )}
                  numberOfLines={1}
                >
                  {sideChat.title}
                </Text>
              </Pressable>
              {canOperate ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Delete side chat {title}", { title: sideChat.title })}
                  hitSlop={6}
                  className="h-6 w-6 items-center justify-center rounded-full"
                  onPress={() => handleCloseTab(sideChat, index)}
                >
                  <SymbolView name="xmark" size={10} tintColorClassName="accent-foreground-muted" />
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}
